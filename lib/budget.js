/**
 * Per-agent plan budgets: a session, a purpose or the default gets a share of a
 * plan window. The budget book is pure; it reads spend from the ledger and the
 * window reading from the usage tracker, and it never blocks without both.
 */

export const BUDGET_WARN_AT = 0.8

/**
 * @typedef {{ window: string, share: number, action: 'warn'|'block' }} Budget
 * @typedef {{ action: 'allow'|'warn'|'block', reason?: 'no-budget'|'no-scope'|'no-meter', budget?: Budget, window?: string, spent?: number, remaining?: number, resetAt?: string }} BudgetCheck
 */

/** How far back a window reaches when no reset was observed. */
const WINDOW_MS = Object.freeze({ '5h': 5 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000 })
const WINDOWS = new Set(Object.keys(WINDOW_MS))

/** @param {number} value */
const round = value => Math.round(value * 1e6) / 1e6

/** @param {any} raw @param {string} label @param {string[]} problems */
function normalizeOne(raw, label, problems) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(label + ': not an object')
    return undefined
  }
  // The plugin row's schema fills `window` and `action` with their defaults inside
  // a budget object, so an entry without a share is what "no budget configured"
  // looks like after validation: unset, not broken.
  if (raw.share === undefined) return undefined
  const window = typeof raw.window === 'string' && WINDOWS.has(raw.window) ? raw.window : undefined
  const share = typeof raw.share === 'number' && Number.isFinite(raw.share) && raw.share > 0 && raw.share <= 1
    ? raw.share
    : undefined
  if (!window || share === undefined) {
    problems.push(label + ': window must be 5h or 7d and share in (0,1]')
    return undefined
  }
  return { window, share, action: raw.action === 'block' ? 'block' : 'warn' }
}

/**
 * The [id, budget] pairs of a sessions or purposes list: a record keyed by id,
 * or the plugin row's list of entries that each carry their id.
 * @param {unknown} list
 * @param {string} label
 * @param {string[]} problems
 * @returns {Array<[string, any]>}
 */
function entriesOf(list, label, problems) {
  if (Array.isArray(list)) {
    /** @type {Array<[string, any]>} */
    const pairs = []
    list.forEach((raw, index) => {
      if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id) pairs.push([raw.id, raw])
      else problems.push(`${label}[${index}]: missing id`)
    })
    return pairs
  }
  return list && typeof list === 'object' ? Object.entries(list) : []
}

/**
 * @param {{ default?: any, sessions?: Record<string, any>|any[], purposes?: Record<string, any>|any[] }|undefined} config
 */
export function normalizeBudgets(config) {
  const problems = []
  const sessions = new Map()
  const purposes = new Map()
  let def
  if (config && typeof config === 'object') {
    if (config.default !== undefined) def = normalizeOne(config.default, 'default', problems)
    for (const [id, raw] of entriesOf(config.sessions, 'sessions', problems)) {
      const budget = normalizeOne(raw, 'sessions.' + id, problems)
      if (budget) sessions.set(id, budget)
    }
    for (const [id, raw] of entriesOf(config.purposes, 'purposes', problems)) {
      const budget = normalizeOne(raw, 'purposes.' + id, problems)
      if (budget) purposes.set(id, budget)
    }
  }
  return { ...(def ? { default: def } : {}), sessions, purposes, problems }
}

/**
 * @param {{
 *   config?: any,
 *   ledger?: { spent: (filter: any) => number|undefined, windowStart?: (account: string, window: string) => number|undefined, accounts?: (filter: { since?: number }) => string[] },
 *   usage?: { get: (account: string) => any },
 *   now?: (() => number) | number
 * }} [options]
 */
export function createBudgetBook(options = {}) {
  const budgets = options.config && options.config.sessions instanceof Map
    ? options.config
    : normalizeBudgets(options.config)
  const ledger = options.ledger
  const usage = options.usage
  const clock = options.now
  const now = () => (typeof clock === 'function' ? clock() : typeof clock === 'number' ? clock : Date.now())

  /**
   * @param {{ sessionId?: string, purpose?: string }} input
   * @returns {{ kind: 'default'|'session'|'purpose', id?: string, budget: any }|undefined}
   */
  function picked(input) {
    if (input.sessionId && budgets.sessions.has(input.sessionId)) {
      return { kind: 'session', id: input.sessionId, budget: budgets.sessions.get(input.sessionId) }
    }
    if (input.purpose && budgets.purposes.has(input.purpose)) {
      return { kind: 'purpose', id: input.purpose, budget: budgets.purposes.get(input.purpose) }
    }
    if (budgets.default) return { kind: 'default', budget: budgets.default }
    return undefined
  }

  /** @param {string|undefined} account */
  function readingOf(account) {
    try {
      return usage && typeof usage.get === 'function' ? usage.get(account) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Who a budget charges: the named session or purpose; the default charges
   * the caller's session, else its purpose, else nobody.
   * @param {{ kind: 'default'|'session'|'purpose', id?: string }} target
   * @param {{ sessionId?: string, purpose?: string }} input
   * @returns {{ sessionId: string }|{ purpose: string }|undefined}
   */
  function scopeOf(target, input) {
    if (target.kind === 'session' && target.id) return { sessionId: target.id }
    if (target.kind === 'purpose' && target.id) return { purpose: target.id }
    if (input.sessionId) return { sessionId: input.sessionId }
    if (input.purpose) return { purpose: input.purpose }
    return undefined
  }

  /**
   * The start of the current window: the later of the window length back
   * from now and the last reset the ledger saw on this account.
   * @param {string|undefined} account
   * @param {string} window
   */
  function sinceOf(account, window) {
    const length = WINDOW_MS[/** @type {'5h'|'7d'} */ (window)]
    const rolling = Number.isFinite(length) ? now() - length : 0
    let reset
    try {
      reset = account && typeof ledger?.windowStart === 'function' ? ledger.windowStart(account, window) : undefined
    } catch {
      reset = undefined
    }
    return typeof reset === 'number' && Number.isFinite(reset) ? Math.max(rolling, reset) : rolling
  }

  /**
   * @param {{ sessionId: string }|{ purpose: string }} scope
   * @param {string|undefined} account
   * @param {string} window
   * @returns {number|undefined}
   */
  function spentOf(scope, account, window) {
    if (!ledger || typeof ledger.spent !== 'function') return undefined
    try {
      const value = ledger.spent({ ...scope, ...(account ? { account } : {}), window, since: sinceOf(account, window) })
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * @param {{ sessionId?: string, purpose?: string, account?: string, window?: string }} [input]
   * @returns {BudgetCheck}
   */
  function check(input = {}) {
    const target = picked(input)
    if (!target) return { action: 'allow', reason: 'no-budget', spent: 0, remaining: 1 }
    const window = input.window || target.budget.window
    const scope = scopeOf(target, input)
    if (!scope) return { action: 'allow', reason: 'no-scope', budget: target.budget, window }
    // Only a fresh reading of this very window may stop a call: no reading,
    // a reading past its reset or a window the plan does not report allows.
    const fresh = freshReading(input.account, window)
    if (!fresh) return { action: 'allow', reason: 'no-meter', budget: target.budget, window }
    const seen = fresh.seen
    const booked = spentOf(scope, input.account, window)
    if (booked === undefined) return { action: 'allow', reason: 'no-meter', budget: target.budget, window }
    // A scope cannot have spent more of a window than the window shows: the
    // cap keeps spend from before an unseen reset from stopping a call.
    const spent = Math.min(booked, Math.max(0, fresh.utilization))
    const remaining = Math.max(0, target.budget.share - spent)
    const action = spent >= target.budget.share && target.budget.action === 'block'
      ? 'block'
      : spent >= target.budget.share * BUDGET_WARN_AT ? 'warn' : 'allow'
    return {
      action,
      budget: target.budget,
      spent,
      remaining,
      window,
      ...(typeof seen.resetAt === 'string' ? { resetAt: seen.resetAt } : {})
    }
  }

  /**
   * The reported utilization of a window, or undefined when check() would
   * allow with no-meter: no reading, a reading past its reset, or a window the
   * reading does not report.
   * @param {string|undefined} account
   * @param {string} window
   * @returns {{ utilization: number, seen: any }|undefined}
   */
  function freshReading(account, window) {
    const seen = readingOf(account)
    const resetAt = typeof seen?.resetAt === 'string' ? Date.parse(seen.resetAt) : Number.NaN
    if (!seen || (Number.isFinite(resetAt) && resetAt <= now())) return undefined
    const reported = Array.isArray(seen.windows) ? seen.windows.find(item => item && item.window === window) : undefined
    const utilization = typeof reported?.utilization === 'number' && Number.isFinite(reported.utilization) ? reported.utilization : undefined
    return utilization === undefined ? undefined : { utilization, seen }
  }

  /**
   * What a scope has spent of a window on one account, counted exactly as
   * check() counts it; undefined where check() has no fresh reading.
   * @param {{ sessionId: string }|{ purpose: string }} scope
   * @param {string} account
   * @param {string} window
   */
  function scopedSpent(scope, account, window) {
    const fresh = freshReading(account, window)
    if (!fresh) return undefined
    const booked = spentOf(scope, account, window)
    return booked === undefined ? undefined : Math.min(booked, Math.max(0, fresh.utilization))
  }

  /** The accounts with a call within the longest window, or undefined without that ledger API. */
  function knownAccounts() {
    if (!ledger || typeof ledger.accounts !== 'function') return undefined
    try {
      const list = ledger.accounts({ since: now() - WINDOW_MS['7d'] })
      return Array.isArray(list) ? list : undefined
    } catch {
      return undefined
    }
  }

  /**
   * One row per configured budget. A budget is checked per account, so a
   * scoped row shows the account where its scope spent the most; the default
   * charges whichever session or purpose calls and has no spend of its own.
   */
  function status() {
    const rows = []
    if (budgets.default) rows.push({ kind: 'default', ...budgets.default })
    for (const [id, budget] of budgets.sessions) rows.push({ kind: 'session', id, ...budget })
    for (const [id, budget] of budgets.purposes) rows.push({ kind: 'purpose', id, ...budget })
    const accounts = knownAccounts()
    return rows.map(row => {
      const base = { kind: row.kind, ...(row.id ? { id: row.id } : {}), window: row.window, share: row.share, action: row.action }
      const scope = row.id ? scopeOf({ kind: row.kind, id: row.id }, {}) : undefined
      if (!scope) return base
      /** @type {{ spent: number, account?: string }|undefined} */
      let fullest
      if (accounts) {
        for (const account of accounts) {
          const value = scopedSpent(scope, account, row.window)
          if (value !== undefined && value > 0 && (!fullest || value > fullest.spent)) fullest = { spent: value, account }
        }
      } else if (freshReading(undefined, row.window)) {
        // A ledger without accounts(): the whole spend, behind the same
        // freshness gate check() applies.
        const value = spentOf(scope, undefined, row.window)
        if (value !== undefined) fullest = { spent: value }
      }
      const spent = round(fullest?.spent ?? 0)
      return { ...base, spent, remaining: round(Math.max(0, row.share - spent)), ...(fullest?.account ? { account: fullest.account } : {}) }
    })
  }

  return { check, status, budgets }
}
