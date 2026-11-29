/**
 * Unthrottle's Web half: the cockpit on the bundle's page in the Plugins view,
 * the status tags beside its title and the two repair buttons at the page head.
 *
 * Plain JavaScript on purpose — no build step, no dependency beyond the React
 * the browser module table hands over. Everything visible comes from the host
 * route `/api/unthrottle/status`, which never carries a token.
 *
 * Styling uses the theme tokens DSH publishes (`--dsw-alias-*`), so the page
 * follows the light and dark themes without plugin CSS of its own.
 */

window.__ModuleLoader__.load({
  id: 'dsh-unthrottle',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const PACKAGE = 'dsh-unthrottle'
    const NS = 'unthrottle'
    const STATUS_API = '/api/unthrottle/status'
    const ACTION_API = '/api/unthrottle/action'
    const SIGNIN_API = '/api/unthrottle/signin'
    const POLL_MS = 20_000

    const de = {
      cockpit: 'Cockpit',
      liveRoutes: 'Routen live',
      providers: 'Anbieter',
      accounts: 'Konten',
      switch: 'Wechseln',
      active: 'aktiv',
      attention: 'braucht dich',
      generating: 'Stand',
      loading: 'Wird geladen …',
      unreachable: 'Der Host antwortet nicht. Läuft das Plugin noch?',
      recheck: 'Neu prüfen',
      reset: 'Pausen löschen',
      working: 'läuft …',
      done: 'erledigt',
      failed: 'fehlgeschlagen',
      pools: 'Pool',
      members: 'Mitglieder',
      servedBy: 'zuletzt bedient von',
      calls: 'Aufrufe',
      noPools: 'Kein Pool konfiguriert.',
      quota: 'Kontingent',
      resetAt: 'Zurückgesetzt',
      noQuota: 'Noch keine Kopfdaten der Abo-Routen gesehen.',
      failovers: 'Letzte Wechsel',
      kindSubscription: 'Abo',
      kindApiKey: 'API-Key',
      kindLocal: 'lokal',
      stateLive: 'live',
      stateSignedIn: 'angemeldet',
      stateSignIn: 'anmelden',
      stateBlocked: 'gesperrt',
      stateKey: 'Key hinterlegt',
      stateNoKey: 'kein Key',
      stateOptIn: 'Freigabe nötig',
      stateReachable: 'erreichbar',
      stateOffline: 'nicht erreichbar',
      cooling: 'Pause',
      expires: 'läuft ab',
      loginExpiresDays: 'Neuanmeldung in {n} Tagen',
      loginExpiresHours: 'Neuanmeldung in {n} Std.',
      minutes: 'min',
      close: 'Schließen',
      host: 'Endpunkt',
      docs: 'Anbieter-Doku',
      models: 'Modelle',
      defaultModel: 'Standardmodell',
      keyFromStore: 'aus dem DSH-Speicher',
      keyFromEnv: 'aus einer Umgebungsvariable',
      keyNone: 'kein Key hinterlegt',
      keyEnvHint: 'Ein hier gespeicherter Key hat Vorrang vor der Umgebungsvariable.',
      keyPlaceholder: 'API-Key einfügen',
      keySave: 'Testen und speichern',
      keySaveAnyway: 'Trotzdem speichern',
      keyRemove: 'Key entfernen',
      keySaved: 'Gespeichert. {n} Modelle verfügbar.',
      keySavedUntested: 'Gespeichert, ohne Test.',
      keyRejected: 'Der Anbieter lehnt den Key ab:',
      keyFormat: 'Das sieht nicht nach einem Key aus (8 bis 4096 Zeichen, ohne Leerzeichen).',
      keyRemoved: 'Key entfernt.',
      keyStillEnv: 'Ein Key aus der Umgebungsvariable bleibt aktiv.',
      test: 'Verbindung testen',
      testOk: 'Verbindung steht: {n} Modelle.',
      testFailed: 'Verbindung fehlgeschlagen:',
      optIn: 'Route freigeben',
      optInHint: 'Diese Route braucht deine ausdrückliche Freigabe. Das Plugin lädt danach neu.',
      optInRisk: 'Der Anbieter erlaubt die Nutzung des Coding-Plans in fremden Programmen möglicherweise nicht. Freigabe auf eigenes Risiko.',
      optInNative: 'DSH bringt diese Route selbst mit. Freigeben ersetzt sie durch die Unthrottle-Route.',
      optInSaved: 'Gespeichert. Das Plugin lädt neu.',
      signInTitle: 'Anmelden',
      signInHint: 'In einem Terminal ausführen, der Browser öffnet sich. Die Route erscheint danach ohne Neustart.',
      signInButton: 'Im Browser anmelden',
      signInAgain: 'Neu anmelden',
      signInOpen: 'Anmeldeseite öffnen',
      signInCodeHint: 'Nach der Freigabe zeigt Claude einen Code. Hier einfügen:',
      signInCodePlaceholder: 'code#state oder ganze Adresse',
      signInConfirm: 'Bestätigen',
      signInDeviceHint: 'Auf der Seite diesen Code bestätigen. Dieses Fenster merkt die Freigabe von selbst.',
      signInWaiting: 'Warte auf Freigabe …',
      signInDone: 'Angemeldet. Die Route ist gleich verfügbar.',
      signInCancel: 'Abbrechen',
      signInOrTerminal: 'Oder im Terminal:',
      accountLabel: 'Kontoname (optional)',
      accountHint: 'Nur a-z, 0-9 und Bindestrich, höchstens 24 Zeichen. Leer lassen für das Standardkonto.',
      signInError_exchange: 'Code abgelehnt. Bitte den Code aus dem zuletzt geöffneten Tab einfügen.',
      'signInError_state-mismatch': 'Der Code gehört zu einem anderen Anmeldeversuch.',
      'signInError_no-code': 'Kein Code eingegeben.',
      signInError_expired: 'Abgelaufen. Bitte neu starten.',
      'signInError_no-refresh': 'Der Anbieter hat keinen Refresh-Token geliefert; Zugriff des Plugins widerrufen und neu anmelden.',
      'signInError_device-start': 'Anmeldung konnte nicht gestartet werden.',
      'signInError_no-state': 'Bitte code#state einfügen, so wie Claude ihn anzeigt.',
      signInError_store: 'Angemeldet, aber der Token konnte nicht gespeichert werden.',
      signInError_poll: 'Die Freigabe ließ sich nicht abfragen. Bitte neu starten.',
      signInError_provider: 'Für diesen Anbieter gibt es hier keine Anmeldung.',
      'signInError_unknown-flow': 'Der Anmeldeversuch ist abgelaufen.',
      signInError_cancelled: 'Abgebrochen.',
      signInError_id: 'Ungültige Anfrage.',
      signInError_superseded: 'Ein neuerer Anmeldeversuch läuft bereits.',
      copy: 'Kopieren',
      copied: 'Kopiert',
      tosRisk: 'Google sperrt Konten, die Antigravity in fremden Programmen nutzen (403 TOS_VIOLATION). Ein AI-Studio-Key über „Google Gemini“ ist der sichere Weg.',
      localHint: 'Lokalen Server starten, dann „Neu prüfen“.',
      errorGeneric: 'Das hat nicht geklappt.',
      reasonNative: 'DSH bringt diese Route selbst mit',
      reasonForeign: 'ein anderes Plugin belegt diese Route',
      reasonOptIn: 'braucht deine Freigabe',
      reasonPolicy: 'durch eine Regel ausgeschaltet',
      tagLive: 'live',
      tagOff: 'aus',
      tagRoute: 'Route aktiv',
      tagNearlyFull: 'fast voll',
      turnVia: 'über',
      turnFallback: 'Ersatz',
      turnSkipped: 'übersprungen:',
      turnFailed: 'kein Anbieter frei',
      quotaSpent: 'Kontingent aufgebraucht',
      quotaPoolAll: 'alle Pool-Mitglieder',
      quotaBack: 'wieder frei um',
      quotaTip: 'Tipp: wähle pool/auto, dann springt Unthrottle beim nächsten Mal selbst auf einen freien Anbieter.',
      quotaPoolTip: 'Gerade ist kein Mitglied frei; der Pool versucht es nach der Pause wieder.',
      quotaNearly: 'fast voll:',
      forecastFull: 'voll in ~{n} min',
      roiTitle: 'Wert zum API-Listenpreis',
      roiPrices: 'Preise Stand',
      roiCalls: 'Aufrufe',
      roiUnpriced: 'kein Listenpreis',
      roiUnpricedCalls: 'ohne Listenpreis',
      roiPlan: 'vom Abo',
      roiCache: 'Cache-Treffer {n} % (zuletzt {m} %, {k} volle Fehlschläge)',
      roiCacheMonth: 'Cache-Treffer {n} % diesen Monat',
      tagOverage: 'Extra-Usage',
      quotaOverage: 'Abo-Fenster aufgebraucht: Aufrufe laufen jetzt über kostenpflichtige Extra-Usage. Für Hintergrundarbeit eine andere Route wählen.',
      billingAt: 'Abrechnungsgrenze',
      healthP95: 'p95 {n}',
      healthFailure: 'Fehler {n} %',
      healthPlan: 'Plan {n} %',
      healthWarnings: 'Warnung: {n}',
      poolRouting: 'Routing {n}',
      poolDecision: 'Entscheidung'
    }
    const en = {
      cockpit: 'Cockpit',
      liveRoutes: 'routes live',
      providers: 'Providers',
      accounts: 'Accounts',
      switch: 'Switch',
      active: 'active',
      attention: 'needs you',
      generating: 'as of',
      loading: 'Loading …',
      unreachable: 'The host does not answer. Is the plugin still running?',
      recheck: 'Recheck',
      reset: 'Clear pauses',
      working: 'running …',
      done: 'done',
      failed: 'failed',
      pools: 'Pool',
      members: 'Members',
      servedBy: 'last served by',
      calls: 'calls',
      noPools: 'No pool configured.',
      quota: 'Quota',
      resetAt: 'Resets',
      noQuota: 'No plan headers seen yet.',
      failovers: 'Recent switches',
      kindSubscription: 'Plan',
      kindApiKey: 'API key',
      kindLocal: 'local',
      stateLive: 'live',
      stateSignedIn: 'signed in',
      stateSignIn: 'sign in',
      stateBlocked: 'blocked',
      stateKey: 'key stored',
      stateNoKey: 'no key',
      stateOptIn: 'needs approval',
      stateReachable: 'reachable',
      stateOffline: 'unreachable',
      cooling: 'paused',
      expires: 'expires in',
      loginExpiresDays: 'Sign in again in {n} days',
      loginExpiresHours: 'Sign in again in {n} h',
      minutes: 'min',
      close: 'Close',
      host: 'Endpoint',
      docs: 'Provider docs',
      models: 'Models',
      defaultModel: 'Default model',
      keyFromStore: 'from the DSH store',
      keyFromEnv: 'from an environment variable',
      keyNone: 'no key stored',
      keyEnvHint: 'A key saved here takes precedence over the environment variable.',
      keyPlaceholder: 'Paste API key',
      keySave: 'Test and save',
      keySaveAnyway: 'Save anyway',
      keyRemove: 'Remove key',
      keySaved: 'Saved. {n} models available.',
      keySavedUntested: 'Saved without a test.',
      keyRejected: 'The provider rejects the key:',
      keyFormat: 'That does not look like a key (8 to 4096 characters, no spaces).',
      keyRemoved: 'Key removed.',
      keyStillEnv: 'A key from the environment variable stays active.',
      test: 'Test connection',
      testOk: 'Connected: {n} models.',
      testFailed: 'Connection failed:',
      optIn: 'Allow this route',
      optInHint: 'This route needs your explicit approval. The plugin reloads afterwards.',
      optInRisk: 'The provider may not allow its coding plan in third-party tools. Allow at your own risk.',
      optInNative: 'DSH ships this route itself. Allowing it replaces it with the Unthrottle route.',
      optInSaved: 'Saved. The plugin reloads.',
      signInTitle: 'Sign in',
      signInHint: 'Run this in a terminal; the browser opens. The route appears without a restart.',
      signInButton: 'Sign in with browser',
      signInAgain: 'Sign in again',
      signInOpen: 'Open sign-in page',
      signInCodeHint: 'After you approve, Claude shows a code. Paste it here:',
      signInCodePlaceholder: 'code#state or the full address',
      signInConfirm: 'Confirm',
      signInDeviceHint: 'Confirm this code on the page. This panel notices the approval by itself.',
      signInWaiting: 'Waiting for approval …',
      signInDone: 'Signed in. The route is available in a moment.',
      signInCancel: 'Cancel',
      signInOrTerminal: 'Or in a terminal:',
      accountLabel: 'Account name (optional)',
      accountHint: 'Only a-z, 0-9 and hyphen, 24 characters at most. Leave empty for the default account.',
      signInError_exchange: 'Code rejected. Paste the code from the tab opened last.',
      'signInError_state-mismatch': 'The code belongs to another sign-in attempt.',
      'signInError_no-code': 'No code entered.',
      signInError_expired: 'Expired. Start again.',
      'signInError_no-refresh': 'The provider returned no refresh token; revoke the app access and sign in again.',
      'signInError_device-start': 'Sign-in could not be started.',
      'signInError_no-state': 'Paste code#state exactly as Claude shows it.',
      signInError_store: 'Signed in, but the token could not be saved.',
      signInError_poll: 'The approval could not be collected. Start again.',
      signInError_provider: 'This provider has no sign-in here.',
      'signInError_unknown-flow': 'The sign-in attempt expired.',
      signInError_cancelled: 'Cancelled.',
      signInError_id: 'Invalid request.',
      signInError_superseded: 'A newer sign-in attempt is already running.',
      copy: 'Copy',
      copied: 'Copied',
      tosRisk: 'Google blocks accounts that use Antigravity in third-party tools (403 TOS_VIOLATION). An AI Studio key through "Google Gemini" is the safe way.',
      localHint: 'Start the local server, then "Recheck".',
      errorGeneric: 'That did not work.',
      reasonNative: 'DSH ships this route itself',
      reasonForeign: 'another plugin owns this route',
      reasonOptIn: 'needs your approval',
      reasonPolicy: 'turned off by a policy',
      tagLive: 'live',
      tagOff: 'off',
      tagRoute: 'route active',
      tagNearlyFull: 'nearly full',
      turnVia: 'via',
      turnFallback: 'fallback',
      turnSkipped: 'skipped:',
      turnFailed: 'no provider free',
      quotaSpent: 'Plan limit reached',
      quotaPoolAll: 'all pool members',
      quotaBack: 'back at',
      quotaTip: 'Tip: pick pool/auto and Unthrottle moves to a free provider by itself next time.',
      quotaPoolTip: 'No member is free right now; the pool tries again after the pause.',
      quotaNearly: 'nearly full:',
      forecastFull: 'full in ~{n} min',
      roiTitle: 'Value at API list prices',
      roiPrices: 'prices as of',
      roiCalls: 'calls',
      roiUnpriced: 'no list price',
      roiUnpricedCalls: 'without list price',
      roiPlan: 'of plan',
      roiCache: 'Cache hits {n} % (recent {m} %, {k} full misses)',
      roiCacheMonth: 'Cache hits {n} % this month',
      tagOverage: 'extra usage',
      quotaOverage: 'Plan window spent: calls now draw from billed extra usage. Pick another route for background work.',
      billingAt: 'Billing boundary',
      healthP95: 'p95 {n}',
      healthFailure: 'failure {n} %',
      healthPlan: 'plan {n} %',
      healthWarnings: 'warning: {n}',
      poolRouting: 'routing {n}',
      poolDecision: 'decision'
    }

    const CSS = `
.ut-root{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary);}
.ut-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;}
.ut-title{font-size:15px;font-weight:600;}
.ut-sub{font-size:12px;color:var(--dsw-alias-label-secondary);}
.ut-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));grid-auto-flow:row dense;gap:8px;}
.ut-card{font:inherit;text-align:left;color:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:4px;min-width:0;transition:border-color .12s;}
.ut-card:hover{border-color:var(--dsw-alias-border-l2);}
.ut-card:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.ut-card[aria-expanded="true"]{border-color:var(--dsw-alias-brand-primary);}
.ut-detail{grid-column:1/-1;border:1px solid var(--dsw-alias-brand-primary);border-radius:10px;padding:14px 16px;background:var(--dsw-alias-bg-layer-2);display:flex;flex-direction:column;gap:12px;}
.ut-detail-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.ut-fields{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;font-size:12px;}
.ut-fields>dt{color:var(--dsw-alias-label-secondary);}
.ut-fields>dd{margin:0;min-width:0;overflow-wrap:anywhere;}
.ut-input{font:inherit;font-size:12px;flex:1 1 260px;min-width:0;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);}
.ut-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}
.ut-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);overflow-x:auto;white-space:nowrap;flex:1 1 260px;min-width:0;}
.ut-note{font-size:12px;color:var(--dsw-alias-label-secondary);}
.ut-warn{font-size:12px;color:var(--dsw-alias-state-warn-primary);}
.ut-ok{font-size:12px;color:var(--dsw-alias-state-success-primary);}
.ut-link{color:var(--dsw-alias-brand-primary);}
.ut-check{display:inline-flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;}
.ut-close{font:inherit;font-size:16px;line-height:1;padding:2px 8px;border-radius:8px;border:1px solid transparent;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;}
.ut-close:hover{border-color:var(--dsw-alias-border-l2);}
.ut-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}
.ut-card[data-state="blocked"]{border-color:var(--dsw-alias-state-error-primary);}
.ut-card[data-state="live"]{border-color:var(--dsw-alias-state-success-primary);}
.ut-name{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ut-meta{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ut-tag{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 8px;font-size:11px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.ut-tag[data-tone="ok"]{color:var(--dsw-alias-state-success-primary);border-color:currentColor;}
.ut-tag[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:currentColor;}
.ut-tag[data-tone="bad"]{color:var(--dsw-alias-state-error-primary);border-color:currentColor;}
.ut-turn{display:flex;gap:6px;align-items:center;margin:4px 0;font-size:12px;}
.ut-signin{display:flex;flex-direction:column;gap:6px;}
.ut-accounts{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;}
.ut-btn-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600;}
.ut-usercode{font-size:15px;letter-spacing:.08em;font-weight:600;}
.ut-ok{font-size:12px;color:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary));}
.ut-roi .ut-row{gap:10px;}
.ut-roi-name{min-width:90px;}
.ut-model-warn{color:var(--dsw-alias-state-warn-primary);}
.ut-quota-notice{position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:1000;display:flex;flex-direction:column;gap:6px;max-width:520px;padding:12px 14px;border-radius:10px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
.ut-model-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.ut-model-serving{color:var(--dsw-alias-label-secondary);}
.ut-tag[data-tone="idle"]{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2);border-style:dashed;}
.ut-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.ut-btn{font:inherit;font-size:12px;padding:4px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;}
.ut-btn:hover{border-color:var(--dsw-alias-brand-primary);}
.ut-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.ut-btn[disabled]{opacity:.6;cursor:default;}
.ut-section{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:8px;}
.ut-chain{display:flex;gap:6px;flex-wrap:wrap;align-items:center;}
.ut-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;}
.ut-bar>span{display:block;height:100%;background:var(--dsw-alias-brand-primary);}
.ut-bar[data-warn="1"]>span{background:var(--dsw-alias-state-warn-primary);}
.ut-window{display:flex;flex-direction:column;gap:3px;}
.ut-none{font-size:12px;color:var(--dsw-alias-label-secondary);}
.ut-error{font-size:12px;color:var(--dsw-alias-state-error-primary);}
.ut-health{display:flex;flex-direction:column;gap:1px;font-size:11px;min-width:0;}
.ut-health-values{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ut-health-warn{font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
`

    /** fetch with a deadline; a host that never answers must not hold the page busy. */
    async function request(url, init = {}) {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), 15_000)
      try {
        const response = await fetch(url, {
          cache: 'no-store',
          ...init,
          signal: deadline.signal,
          headers: { accept: 'application/json', ...(init.headers || {}) }
        })
        const body = await response.json().catch(() => undefined)
        return { ok: response.ok, status: response.status, body }
      } finally {
        clearTimeout(timer)
      }
    }

    /**
     * One status snapshot per page. A single fetch loop feeds every cockpit,
     * badge, action button and label; it starts with the first subscriber and
     * stops with the last one, and it pauses while the page is hidden.
     */
    const store = {
      phase: 'loading',
      status: undefined,
      error: undefined,
      subscribers: new Set(),
      timer: undefined,
      inflight: undefined
    }

    function notifyStore() {
      for (const listener of store.subscribers) {
        try {
          listener()
        } catch {
          // one failing subscriber must not starve the others
        }
      }
    }

    async function readStatus() {
      try {
        const response = await request(STATUS_API)
        if (!response.ok || !response.body) {
          store.error = `HTTP ${response.status}`
          store.phase = store.status ? 'ready' : 'error'
        } else {
          store.status = response.body
          store.error = undefined
          store.phase = 'ready'
        }
      } catch (error) {
        store.error = String(error && error.message ? error.message : error)
        store.phase = store.status ? 'ready' : 'error'
      }
      notifyStore()
    }

    /** Refresh the shared snapshot; concurrent callers share one request. */
    function reloadStatus() {
      if (store.inflight) return store.inflight
      const promise = readStatus().finally(() => {
        if (store.inflight === promise) store.inflight = undefined
      })
      store.inflight = promise
      return promise
    }

    function startPoll() {
      if (store.timer) return
      void reloadStatus()
      store.timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void reloadStatus()
      }, POLL_MS)
    }

    function stopPoll() {
      if (!store.timer) return
      clearInterval(store.timer)
      store.timer = undefined
    }

    /**
     * The live snapshot. A failed poll keeps the last good snapshot on screen
     * and only reports the error beside it.
     */
    function useStatus() {
      const [, setVersion] = useState(0)
      useEffect(() => {
        const listener = () => setVersion(version => version + 1)
        store.subscribers.add(listener)
        if (store.subscribers.size === 1) startPoll()
        return () => {
          store.subscribers.delete(listener)
          if (!store.subscribers.size) stopPoll()
        }
      }, [])
      // An action answer already carries the fresh snapshot; take it without a second request.
      const adopt = useCallback((status) => {
        if (status && typeof status === 'object') {
          store.status = status
          store.error = undefined
          store.phase = 'ready'
          notifyStore()
        }
      }, [])
      return { phase: store.phase, status: store.status, error: store.error, reload: reloadStatus, adopt }
    }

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

    const isOwnPage = props => {
      const name = subjectName(props)
      return typeof name === 'string' && (name === PACKAGE || name === 'unthrottle')
    }

    const REPORT_API = '/api/unthrottle/client-report'
    const VERSION = '1.1.3'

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

    /** A short identifier from whatever the page hands over; values never leave. */
    function shortId(value) {
      const text = String(value === undefined || value === null ? '' : value).trim().split(/\s+/)[0]
      return /^[a-z0-9-]{1,32}$/i.test(text) ? text : undefined
    }

    /** The theme the document itself carries, as a fallback. */
    function documentTheme() {
      try {
        return shortId(document.documentElement.dataset.theme || document.documentElement.className)
      } catch {
        return undefined
      }
    }

    /** Slot pages may hand their theme store in; the document stays the fallback. */
    const noSlotTheme = () => undefined
    function useSlotTheme(props) {
      // Frozen at the first render: switching between the slot's hook and the
      // no-op later would change the number of hooks this component calls.
      const frozen = useRef(undefined)
      if (frozen.current === undefined) frozen.current = props && typeof props.useTheme === 'function' ? props.useTheme : noSlotTheme
      return shortId(frozen.current(state => state && state.active && state.active.colorScheme))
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
    function useMountReport(slot, props, rendered) {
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
    const guarded = (slot, Component, t) => function GuardedEntry(inner) {
      return h(Guard, { slot }, h(Component, { ...inner, t, reportSlot: slot }))
    }

    const KIND = (t, kind) => (kind === 'subscription' ? t('kindSubscription') : kind === 'local' ? t('kindLocal') : t('kindApiKey'))
    const STATE_LABEL = (t, state) => ({
      live: t('stateLive'),
      'signed-in': t('stateSignedIn'),
      'sign-in': t('stateSignIn'),
      blocked: t('stateBlocked'),
      key: t('stateKey'),
      'no-key': t('stateNoKey'),
      'opt-in': t('stateOptIn'),
      reachable: t('stateReachable'),
      offline: t('stateOffline')
    })[state] || state
    const STATE_TONE = state => ({
      live: 'ok',
      'signed-in': 'ok',
      key: 'ok',
      reachable: 'ok',
      blocked: 'bad',
      'sign-in': 'warn',
      'opt-in': 'warn',
      offline: 'idle'
    })[state] || undefined

    const REASON = (t, code) => ({
      native: t('reasonNative'),
      foreign: t('reasonForeign'),
      'opt-in': t('reasonOptIn'),
      policy: t('reasonPolicy')
    })[code]

    function Tag({ tone, children }) {
      return h('span', { className: 'ut-tag', ...(tone ? { 'data-tone': tone } : {}) }, children)
    }

    const LOGIN_WARN_S = 7 * 86_400
    const fill = (text, n) => String(text).replace('{n}', String(n))

    /** A named account slot: lower case, a-z0-9 and hyphen, 24 characters at most. */
    const accountSlot = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24)

    /** "Sign in again in n days" for a login that ends within a week. */
    function loginExpiryText(t, seconds) {
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds >= LOGIN_WARN_S) return undefined
      if (seconds < 86_400) return fill(t('loginExpiresHours'), Math.max(1, Math.ceil(seconds / 3_600)))
      return fill(t('loginExpiresDays'), Math.ceil(seconds / 86_400))
    }

    /** A duration in milliseconds: bare below a second, one decimal in seconds above. */
    const formatMs = value => (value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`)

    /**
     * The compact health line of one provider: p95, failure share and plan use,
     * then the host's own warnings in the warn tone. A reading that is missing
     * stays away, and a provider without health data gets no line at all.
     */
    function healthLine(t, health) {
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
    function cardAccounts(card) {
      return Array.isArray(card.accounts) ? card.accounts.filter(account => account && typeof account === 'object') : []
    }

    function ProviderCard({ card, t, open, onToggle }) {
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

    /** One line of feedback under an action: tone plus text. */
    function Feedback({ result }) {
      if (!result) return null
      return h('span', { className: result.tone === 'ok' ? 'ut-ok' : result.tone === 'warn' ? 'ut-warn' : 'ut-error', role: 'status' }, result.text)
    }

    /** Copyable command line. */
    function CommandLine({ command, t }) {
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

    /**
     * Sign-in run by the host: Claude shows its authorize page and takes the
     * pasted code back, xAI shows a device code and the host waits for approval.
     */
    function SignIn({ card, t, again, onDone }) {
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

    /**
     * What a click on a tile opens: the provider's facts and what can be done
     * about it here, keys, a connection test, the opt-in and the sign-in line.
     */
    function ProviderDetail({ card, t, onClose, onStatus, onReload }) {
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

        card.kind === 'subscription' && card.signInApp
          ? h(SignIn, { card, t, again: !(card.state === 'sign-in' || card.state === 'blocked'), onDone: () => { void providerCall({ action: 'test', id: card.id }).then(answer => { if (answer && answer.status) onStatus(answer.status) }).catch(() => undefined) } })
          : null,
        card.kind === 'subscription' && card.signIn && (card.state === 'sign-in' || card.state === 'blocked')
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

    function PoolCard({ pool, t }) {
      const decision = Array.isArray(pool.decision) ? pool.decision.filter(entry => entry && typeof entry.key === 'string' && entry.key) : []
      const entryText = entry => `${entry.key}${typeof entry.reason === 'string' && entry.reason ? ` (${entry.reason})` : ''}`
      // The leading entries are the order the pool tries; more than three is noise.
      const shown = decision.slice(0, 3).map(entryText)
      if (decision.length > shown.length) shown.push('…')
      return h('div', { className: 'ut-section' },
        h('div', { className: 'ut-row' },
          h('span', { className: 'ut-title' }, `${t('pools')} ${pool.name}`),
          pool.live ? h(Tag, { tone: 'ok' }, t('tagLive')) : h(Tag, null, t('tagOff'))),
        h('div', { className: 'ut-chain' },
          ...pool.members.map((member, index) => h(React.Fragment, { key: member.key },
            index > 0 ? h('span', { className: 'ut-sub' }, '→') : null,
            h(Tag, {
              tone: member.coolingS ? 'warn' : member.available ? 'ok' : 'idle',
              title: member.coolingReason || undefined
            }, member.coolingS ? `${member.key} · ${t('cooling')} ${member.coolingS} s` : member.key)))),
        pool.routing ? h('span', { className: 'ut-meta' }, fill(t('poolRouting'), pool.routing)) : null,
        shown.length
          ? h('span', { className: 'ut-meta', title: decision.map(entryText).join('\n') },
            `${t('poolDecision')}: ${shown.join(' → ')}`)
          : null,
        pool.servedBy
          ? h('span', { className: 'ut-meta' }, `${t('servedBy')} ${pool.servedBy}${pool.servedAt ? ` · ${new Date(pool.servedAt).toLocaleTimeString()}` : ''} · ${pool.calls} ${t('calls')}`)
          : null,
        pool.failovers.length
          ? h('span', { className: 'ut-meta', title: pool.failovers.map(entry => `${new Date(entry.at).toLocaleTimeString()} ${entry.member} ${entry.code} ${entry.cooldownS}s`).join('\n') },
            `${t('failovers')}: ${pool.failovers.slice(0, 3).map(entry => `${entry.member} ${entry.code}`).join(', ')}`)
          : null)
    }

    function QuotaCard({ entry, t }) {
      const windows = entry.windows || []
      // Counted from now, not from the reading: an old reading must not keep
      // promising "full in ~30 min" after that time has passed.
      const fullAt = entry.forecast && typeof entry.forecast.fullAt === 'string' ? Date.parse(entry.forecast.fullAt) : NaN
      const left = Number.isFinite(fullAt) ? (fullAt - Date.now()) / 60000 : NaN
      const forecast = Number.isFinite(left) && left > 0 ? Math.max(1, left) : undefined
      return h('div', { className: 'ut-section' },
        h('div', { className: 'ut-row' },
          h('span', { className: 'ut-title' }, `${t('quota')} · ${entry.provider}`),
          entry.overage ? h(Tag, { tone: 'bad' }, t('tagOverage')) : entry.warn ? h(Tag, { tone: 'warn' }, t('tagNearlyFull')) : null,
          entry.status ? h(Tag, null, entry.status) : null),
        entry.overage ? h('span', { className: 'ut-warn' }, t('quotaOverage')) : null,
        forecast !== undefined ? h('span', { className: 'ut-warn' }, fill(t('forecastFull'), Math.round(forecast))) : null,
        ...windows.map(window => h('div', { className: 'ut-window', key: window.window },
          h('span', { className: 'ut-meta' }, `${window.window} · ${Math.round(window.utilization * 100)} %`),
          h('div', { className: 'ut-bar', 'data-warn': window.utilization >= 0.9 ? '1' : '0' },
            h('span', { style: { width: `${Math.min(100, Math.max(0, window.utilization * 100))}%` } })))),
        entry.resetAt ? h('span', { className: 'ut-meta' }, `${t('resetAt')} ${new Date(entry.resetAt).toLocaleString()}`) : null,
        entry.billingResetAt ? h('span', { className: 'ut-meta' }, `${t('billingAt')} ${new Date(entry.billingResetAt).toLocaleString()}`) : null)
    }

    /** What this month's use would have cost at API list prices, per provider. */
    function RoiCard({ roi, latency, t }) {
      const rows = (roi && roi.providers) || []
      if (!rows.length) return null
      const usd = (value) => `$${value.toFixed(2)}`
      const latencyOf = new Map((latency || []).map(entry => [entry.provider, entry]))
      const latencyLine = (provider) => {
        const entry = latencyOf.get(provider)
        if (!entry) return null
        return h('div', { className: 'ut-row', key: `${provider}-latency` },
          h('span', { className: 'ut-sub' }, `TTFT p50 ${formatMs(entry.p50)} · p95 ${formatMs(entry.p95)}`))
      }
      // Month rate first; the in-memory last 50 calls are added once this
      // process has seen a call, and only they decide the warn tone.
      const cacheLine = (row) => {
        if (typeof row.cacheHitRate !== 'number') return null
        const n = Math.round(row.cacheHitRate * 100)
        if (typeof row.recentCacheHitRate !== 'number') {
          return h('div', { className: 'ut-row', key: `${row.provider}-cache` },
            h('span', { className: 'ut-sub' }, String(t('roiCacheMonth')).replace('{n}', String(n))))
        }
        const m = Math.round(row.recentCacheHitRate * 100)
        const k = row.cacheMisses || 0
        const text = String(t('roiCache')).replace('{n}', String(n)).replace('{m}', String(m)).replace('{k}', String(k))
        return h('div', { className: 'ut-row', key: `${row.provider}-cache` },
          h('span', { className: m < 70 ? 'ut-warn' : 'ut-sub' }, text))
      }
      return h('div', { className: 'ut-section ut-roi' },
        h('div', { className: 'ut-row' },
          h('span', { className: 'ut-title' }, `${t('roiTitle')} · ${roi.month}`),
          h('span', { className: 'ut-sub' }, `${t('roiPrices')} ${roi.pricesChecked}`)),
        ...rows.map(row => h('div', { className: 'ut-row', key: row.provider },
          h('span', { className: 'ut-meta ut-roi-name' }, row.provider),
          h('span', { className: 'ut-meta' }, `${row.calls} ${t('roiCalls')}`),
          row.calls > row.unpriced ? h('strong', null, usd(row.valueUsd)) : h('span', { className: 'ut-sub' }, t('roiUnpriced')),
          typeof row.multiple === 'number'
            ? h(Tag, { tone: row.multiple >= 1 ? 'ok' : 'idle' }, `${row.multiple.toFixed(2)}× ${t('roiPlan')} ${usd(row.planUsd)}`)
            : null,
          row.unpriced > 0 && row.calls > row.unpriced ? h('span', { className: 'ut-sub' }, `${row.unpriced} ${t('roiUnpricedCalls')}`) : null,
          cacheLine(row),
          latencyLine(row.provider))))
    }

    /** The cockpit: one card per provider, the pool chain and the plan windows. */
    function Cockpit(props) {
      const t = props.t || (key => key)
      useMountReport(props.reportSlot || 'plugins.bundle.config', props, true)
      const { phase, status, error, reload, adopt } = useStatus()
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState(undefined)
      const [selected, setSelected] = useState(undefined)
      const toggle = useCallback((id) => setSelected(current => (current === id ? undefined : id)), [])
      const close = useCallback(() => {
        const id = selected
        setSelected(undefined)
        // Give focus back to the tile that opened the panel.
        if (id) setTimeout(() => document.querySelector(`[aria-controls="ut-detail-${id}"]`)?.focus?.(), 0)
      }, [selected])

      const run = useCallback(async action => {
        setBusy(action)
        setNote(undefined)
        try {
          const response = await request(ACTION_API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action })
          })
          setNote(response.ok ? t('done') : t('failed'))
          if (response.ok) await reload()
        } catch {
          setNote(t('failed'))
        } finally {
          setBusy('')
        }
      }, [reload, t])

      if (phase === 'loading') return h('div', { className: 'ut-root' }, h('span', { className: 'ut-none' }, t('loading')))
      if (phase === 'error' || !status) {
        return h('div', { className: 'ut-root' },
          h('div', { className: 'ut-row' },
            h('span', { className: 'ut-title' }, t('cockpit')),
            h('button', { className: 'ut-btn', type: 'button', onClick: () => reload() }, t('recheck'))),
          h('span', { className: 'ut-error' }, error ? `${t('unreachable')} (${error})` : t('unreachable')))
      }

      const summary = status.summary || {}
      return h('div', { className: 'ut-root' },
        h('div', { className: 'ut-head' },
          h('div', { className: 'ut-row' },
            h('span', { className: 'ut-title' }, t('cockpit')),
            h(Tag, { tone: summary.liveRoutes > 0 ? 'ok' : 'idle' }, `${summary.liveRoutes} ${t('liveRoutes')}`),
            h(Tag, null, `${summary.providers} ${t('providers')}`),
            summary.needsAttention > 0 ? h(Tag, { tone: 'bad' }, `${summary.needsAttention} ${t('attention')}`) : null,
            summary.quotaWarning ? h(Tag, { tone: 'warn' }, t('quota')) : null),
          h('span', { className: 'ut-sub' }, `${t('generating')} ${new Date(status.generatedAt).toLocaleTimeString()}`)),
        h('div', { className: 'ut-row' },
          h('button', { className: 'ut-btn', type: 'button', disabled: busy !== '', onClick: () => run('recheck') },
            busy === 'recheck' ? t('working') : t('recheck')),
          h('button', { className: 'ut-btn', type: 'button', disabled: busy !== '', onClick: () => run('reset-cooldowns') },
            busy === 'reset-cooldowns' ? t('working') : t('reset')),
          note ? h('span', { className: 'ut-sub' }, note) : null),
        h('div', { className: 'ut-cards' }, ...(status.providers || []).flatMap(card => [
          h(ProviderCard, { key: card.id, card, t, open: selected === card.id, onToggle: toggle }),
          selected === card.id
            ? h(ProviderDetail, { key: `${card.id}-detail`, card, t, onClose: close, onStatus: adopt, onReload: reload })
            : null
        ])),
        (status.pools || []).length
          ? h('div', { className: 'ut-root' }, ...status.pools.map(pool => h(PoolCard, { key: pool.id, pool, t })))
          : h('div', { className: 'ut-section' }, h('span', { className: 'ut-none' }, t('noPools'))),
        (status.quota || []).length
          ? h('div', { className: 'ut-root' }, ...status.quota.map(entry => h(QuotaCard, { key: entry.provider, entry, t })))
          : h('div', { className: 'ut-section' }, h('span', { className: 'ut-none' }, t('noQuota'))),
        h(RoiCard, { roi: status.roi, latency: status.latency, t }))
    }

    /** Reports its props once and passes through whatever DSH put inside the slot. */
    function Probe(props) {
      useMountReport(props.reportSlot || 'probe', props, false)
      return props.children ?? null
    }

    // Labels and the quota notice read the same shared snapshot as the cockpit.
    function pollServing() {
      return reloadStatus()
    }
    /** The latest status snapshot, refreshed by the one shared poll. */
    function useServingStatus() {
      return useStatus().status
    }
    function servedByOf(status, poolId) {
      const pool = ((status && status.pools) || []).find(entry => entry.id === poolId)
      return pool && typeof pool.servedBy === 'string' ? pool.servedBy : undefined
    }

    // The route the composer has selected, so the quota notice only claims
    // failures of Unthrottle routes and leaves every other provider's notice alone.
    // Written only by the composer's trigger label (placement 'trigger'), after
    // render; picker options and menus never change it.
    // DSH's quota owner carries no session id, so the notice follows the
    // trigger that changed last; a trigger clears its claim when it unmounts.
    const selection = { provider: undefined, poolId: undefined, triggers: new Map() }
    // Every mounted trigger keeps its entry; the latest one decides, and when it
    // goes away the one mounted before it takes over again.
    function applySelection() {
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
    function claimsQuota(owner, provider) {
      return owner && owner.code === 'QUOTA' && ownProvider(provider) ? owner : null
    }
    /** The fullest plan window of a provider, as { utilization, resetAt, window }. */
    function fullestWindow(status, provider) {
      const entry = ((status && status.quota) || []).find(item => item.provider === provider)
      if (!entry) return undefined
      const top = (entry.windows || []).reduce((best, window) => (!best || window.utilization > best.utilization ? window : best), undefined)
      return top ? { utilization: top.utilization, resetAt: entry.resetAt, window: top.window } : undefined
    }

    /** shell.quota-notice, claimed for Unthrottle routes: which plan is spent and when it returns. */
    function QuotaNotice(props) {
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
      return h('div', { className: 'ut-quota-notice', role: 'alert' },
        h('div', { className: 'ut-row' },
          h('strong', null, t('quotaSpent')),
          h('span', { className: 'ut-sub' }, props && props.seat === 'panel'
            ? spent.map(entry => entry.provider).join(', ')
            : provider === 'pool' ? t('quotaPoolAll') : provider || '')),
        ...spent.map(entry => h('div', { key: entry.provider, className: 'ut-sub' },
          `${entry.provider}: ${Math.round(entry.utilization * 100)} % ${entry.window || ''}${entry.resetAt ? ` · ${t('quotaBack')} ${new Date(entry.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`)),
        h('div', { className: 'ut-sub' }, provider === 'pool' ? t('quotaPoolTip') : t('quotaTip')),
        typeof dismiss === 'function' ? h('button', { className: 'ut-btn', type: 'button', onClick: () => dismiss() }, t('close')) : null)
    }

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
    function TurnTag(props) {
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

    /**
     * conversation.input.model.label: DSH hands the selected provider and model
     * and draws nothing itself here, so this entry must always show the model
     * name. Pool routes add the member that served last.
     */
    function ModelLabel(props) {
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

    /** Tags beside the page title: how many routes are live and which pool member serves. */
    function TitleBadges(props) {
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
    function HeadActions(props) {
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

    return {
      // `theme` is read through the slot's useTheme standard prop on 0.2.3 and
      // through the injected source on 0.2.2; the service exists in both.
      inject: ['slots', 'locale', 'theme'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { de, en }), 'dsh-unthrottle: dictionaries')
        ctx.effect(() => {
          const tag = document.createElement('style')
          tag.dataset.plugin = PACKAGE
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => tag.remove()
        }, 'dsh-unthrottle: styles')

        const t = ctx.locale.bind(NS)

        // The bundle's own page: this key is dispatched only for our package.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE,
          locale: NS
        }, guarded('plugins.bundle.config', Cockpit, t)))

        ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
          name: 'plugins.detail.badge',
          id: 'unthrottle-state',
          order: 20,
          locale: NS
        }, guarded('plugins.detail.badge', TitleBadges, t)))

        ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
          name: 'plugins.detail.actions',
          id: 'unthrottle-actions',
          order: 20,
          locale: NS
        }, guarded('plugins.detail.actions', HeadActions, t)))

        // M3 probes: learn what DSH hands the conversation slots before drawing
        // anything there. They render nothing of their own (the label keeps the
        // shipped children) and report prop names once per mount.
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'unthrottle-turn',
          order: 90,
          locale: NS
        }, guarded('conversation.chat.turnTail', TurnTag, t)))

        ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
          name: 'conversation.input.model.label',
          locale: NS
        }, guarded('conversation.input.model.label', ModelLabel, t)))

        // DSH raises this notice when a turn ends with QUOTA; claim it only while
        // an Unthrottle route is selected, so other providers keep their own notice.
        // Know our own routes before the first failure, not only once a label polls.
        void pollServing()
        // One notice, one seat: the frame's shell slot while DSH declares it, the
        // session panel section once that is the only seat left. Both seats together
        // keep a single entry, and no seat at all degrades to no notice.
        const quotaSeats = { shell: false, panel: false }
        let panelSeat
        const setQuotaSeat = () => {
          if (quotaSeats.shell) {
            if (panelSeat) {
              panelSeat()
              panelSeat = undefined
            }
          } else if (quotaSeats.panel && !panelSeat) {
            panelSeat = ctx.slots.register({
              name: 'conversation.session.panel.section',
              id: 'unthrottle-quota',
              order: 90,
              locale: NS
            }, guarded('conversation.session.panel.section', (inner) => QuotaNotice({ ...inner, seat: 'panel' }), t))
          }
        }
        ctx.slots.inject('shell.quota-notice', () => {
          quotaSeats.shell = true
          const dispose = ctx.slots.register({
            name: 'shell.quota-notice',
            locale: NS,
            select: (owner) => claimsQuota(owner, selection.provider)
          }, guarded('shell.quota-notice', QuotaNotice, t))
          setQuotaSeat()
          return () => {
            quotaSeats.shell = false
            dispose()
            setQuotaSeat()
          }
        })
        ctx.slots.inject('conversation.session.panel.section', () => {
          quotaSeats.panel = true
          setQuotaSeat()
          return () => {
            quotaSeats.panel = false
            if (panelSeat) {
              panelSeat()
              panelSeat = undefined
            }
          }
        })
      }
    }
  }
})
