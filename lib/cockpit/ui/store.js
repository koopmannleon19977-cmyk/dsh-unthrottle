/**
 * The shared status store: one request loop feeds every cockpit, badge, label and notice.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { useCallback, useEffect, useState, STATUS_API, POLL_MS, HIDDEN_POLL_MS } from './runtime.js'

/** fetch with a deadline; a host that never answers must not hold the page busy. */
export async function request(url, init = {}) {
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
    const etag = response.headers && typeof response.headers.get === 'function' ? response.headers.get('etag') || undefined : undefined
    return { ok: response.ok, status: response.status, body, etag }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * One status snapshot per page. A single fetch loop feeds every cockpit,
 * badge, action button and label; it starts with the first subscriber and
 * stops with the last one. While the page is hidden it reads once a minute
 * instead of every 20 s, and it reads at once when the page is shown again.
 * Reads are conditional: the last ETag goes out as If-None-Match, and a 304
 * keeps the cached snapshot.
 */
export const store = {
  phase: 'loading',
  status: undefined,
  error: undefined,
  subscribers: new Set(),
  timer: undefined,
  inflight: undefined,
  // The tag of the snapshot in `status`, when it came from the status route.
  etag: undefined,
  // When the last read started, for the slower cadence of a hidden page.
  readAt: 0,
  onVisible: undefined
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
  store.readAt = Date.now()
  try {
    const conditional = store.etag && store.status ? { headers: { 'if-none-match': store.etag } } : {}
    const response = await request(STATUS_API, conditional)
    if (response.status === 304 && store.status) {
      // Not modified: the snapshot on screen is still the current one.
      store.error = undefined
      store.phase = 'ready'
    } else if (!response.ok || !response.body) {
      store.error = `HTTP ${response.status}`
      store.phase = store.status ? 'ready' : 'error'
    } else {
      store.status = response.body
      store.etag = response.etag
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
export function reloadStatus() {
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
    // Interval ticks jitter; a third tick a few ms short of 60 s after the last
    // read would be skipped and the read would wait for the next one (80 s).
    // Half a tick of slack keeps a hidden tab at one read a minute.
    if (isHidden() && Date.now() - store.readAt < HIDDEN_POLL_MS - POLL_MS / 2) return
    void reloadStatus()
  }, POLL_MS)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    store.onVisible = () => {
      if (!isHidden()) void reloadStatus()
    }
    document.addEventListener('visibilitychange', store.onVisible)
  }
}

function isHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function stopPoll() {
  if (!store.timer) return
  clearInterval(store.timer)
  store.timer = undefined
  if (store.onVisible && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', store.onVisible)
  }
  store.onVisible = undefined
}

/**
 * The live snapshot. A failed poll keeps the last good snapshot on screen
 * and only reports the error beside it.
 */
export function useStatus() {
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
      // The tag belongs to the snapshot the route sent, not to this one.
      store.etag = undefined
      store.error = undefined
      store.phase = 'ready'
      notifyStore()
    }
  }, [])
  return { phase: store.phase, status: store.status, error: store.error, reload: reloadStatus, adopt }
}
