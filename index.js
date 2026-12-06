import z from '@deepseek-ai/schemastery'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAboAdapterClass, PROVIDERS, enabledProviders, rateLimitWarning, resolveCacheTtl, routeSelection } from './lib/adapter.js'
import { buildStatus } from './lib/cockpit/status.js'
import { cockpitRoutes, ownsRoutes } from './lib/cockpit/host.js'
import { createUsageTracker, statusInput } from './lib/cockpit/live.js'
import { statusTool } from './lib/cockpit/tool.js'
import { createClientReports } from './lib/cockpit/reports.js'
import { createTurnLedger, turnsRoute } from './lib/cockpit/turns.js'
import { createRoiLedger, roiPath } from './lib/cockpit/roi.js'
import { listPrice, tokenClasses } from './lib/cockpit/prices.js'
import { callsLeftOf, createPlanRateLearner, planRatePath } from './lib/plan-rate.js'
import { createLedger, ledgerPath } from './lib/ledger.js'
import { createDriftBook, driftPath } from './lib/meter-drift.js'
import { DEFAULT_STATUS_SOURCES, createStatusFeed } from './lib/status-feed.js'
import { bookUsage, shareOfCall } from './lib/booking.js'
import { createBudgetBook } from './lib/budget.js'
import { cheapestPromptUsage, createFitCheck } from './lib/fit.js'
import { conversationKey, createCacheBreakBook } from './lib/cache-breaks.js'
import { SIGNIN_PROVIDERS, createSignIn, signInRoute } from './lib/cockpit/signin.js'
import { BUILD_EDITION, isPublicEdition, resolveEdition, subscriptionProviders } from './lib/edition.js'
import { acknowledgementMissing, patchLine } from './lib/compliance.js'
import { providerActions } from './lib/cockpit/providers.js'
import { CREDENTIAL_PROVIDERS, GrantStore, LEGACY_RECORD_SCOPE, RECORD_SCOPE, legacyGrantFile, migrateLegacyGrants, migrateRecordScope } from './lib/credentials.js'
import { accountsPath, createAccountIndex } from './lib/accounts.js'
import { createHubAdapterClass, hubProviderRoutes, probeLocal } from './lib/hub/adapter.js'
import { presetNeedsAcknowledgement } from './lib/hub/policy.js'
import { createLatencyBook } from './lib/latency.js'
import { createKeySource } from './lib/hub/keys.js'
import { DEFAULT_POOLS, POOL_PROVIDER, RoutingLedger, memberAccount, normalizePools, parseMember } from './lib/hub/pool.js'
import { createRepair } from './lib/repair.js'
import { createHealth } from './lib/hub/breaker.js'
import { createPoolStatus } from './lib/hub/pool-status.js'
import { loadRegistry } from './lib/hub/registry.js'
import { onJsonTruncated } from './lib/sse.js'
import { createRegistrations } from './lib/openai-registration.js'
import { forecastFull, planUtilizationOf } from './lib/usage.js'
import { ALERT_EVENTS, DEFAULT_MIN_INTERVAL_MINUTES, createNotifier, createOverageGate } from './lib/alerts.js'

const { LlmAdapter, LlmError, attributionHeaders } = dshLlm
/** Optional in older runtimes; text-only pool members get image placeholders through it. */
const projectImagesForTextModel = typeof dshLlm.projectImagesForTextModel === 'function'
  ? dshLlm.projectImagesForTextModel
  : undefined

export const name = 'dsh-unthrottle'
export const inject = ['llm', 'credentials']

/** The sign-in CLI the cockpit shows for a subscription without a grant. */
const LOGIN_SCRIPT = fileURLToPath(new URL('./bin/login.mjs', import.meta.url))

/** The row id `cordis.patch.yml` gives this bundle; the row that serves the cockpit routes. */
export const ROW_ID = 'unthrottle'

/**
 * Whether this build ships the Claude subscription route. The public build
 * does not, so its schema has no toggle, preset, plan price, meter flag or
 * acknowledgement example for it: those keys exist in the full edition only.
 */
const FULL = !isPublicEdition(BUILD_EDITION)
/** @template {object} T @param {() => T} shape built only in the full edition, so the public schema never creates what it leaves out @returns {T|{}} */
const fullOnly = (shape) => (FULL ? shape() : {})

const providerToggle = (defaultEnabled, label) => z.object({
  enabled: z.boolean().default(defaultEnabled).description(`Register the ${label} subscription route when a grant is present.`)
}).default({ enabled: defaultEnabled })

export const Config = z.object({
  providers: z.object({
    ...fullOnly(() => ({ anthropic: providerToggle(true, 'Claude Pro/Max') })),
    xai: providerToggle(true, 'SuperGrok / X Premium'),
    openai: providerToggle(true, 'ChatGPT plan (Sign in with ChatGPT)'),
    antigravity: providerToggle(false, 'Google Antigravity (Gemini-only, account TOS risk)')
  }).default({
    ...fullOnly(() => ({ anthropic: { enabled: true } })),
    xai: { enabled: true },
    openai: { enabled: true },
    antigravity: { enabled: false }
  }).description('Per-provider route toggles. A provider registers only when enabled AND backed by a stored grant.'),
  routes: z.union([z.const('hub'), z.const('legacy')]).default('hub')
    .description('Route registration. hub (default) serves subscriptions through the registry presets and keeps the verified provider modules as their transport; legacy keeps the direct subscription routes and only adds BYOK hub routes.'),
  compliance: z.object({
    acknowledged: z.array(z.string()).default([])
      .description(`Consumer-plan OAuth routes you have acknowledged by provider id${FULL ? ', e.g. [anthropic]' : ''}. A route listed in its descriptor as consumer-oauth stays unregistered until its provider appears here${FULL ? '; an API key is the conforming path. "dsh-unthrottle ack <provider>" prints the line.' : '.'}`)
  }).default({ acknowledged: [] })
    .description('Acknowledgement for consumer-plan OAuth routes. Unacknowledged routes are reported as acknowledgement needed in the cockpit; presets.<id>: true cannot replace this.'),
  hub: z.object({
    enabled: z.boolean().default(true)
      .description('Register descriptors from providers.d as model routes.'),
    providers: z.array(z.string()).default([])
      .description('Optional allowlist of descriptor ids; an empty list means every descriptor whose key or policy-enabled preset is available.'),
    presets: z.boolean().default(true)
      .description('Allow OAuth presets to register according to their policy. false turns every preset off.'),
    optIn: z.array(z.string()).default([])
      .description('Descriptor ids that need an explicit decision: key-based plans whose policy is not standard (zai-coding, zhipu-coding) and descriptors the harness also ships natively (deepseek).'),
    dirs: z.array(z.string()).default([])
      .description('Extra descriptor directories; $DSH_HOME/providers.d is always read. A user descriptor replaces the bundled one with the same id.'),
    localProbe: z.boolean().default(true)
      .description('Register keyless loopback endpoints (Ollama, LM Studio) only while they answer; checked every 60 seconds.'),
    prepaid: z.array(z.string()).default(['deepseek-account'])
      .description('Route ids whose calls are already paid for outside the API, e.g. the native DeepSeek route (deepseek-account). Their pool members count as cost $0 in cheapest-adequate, are never counted toward monthlyCapUsd and are never moved behind it as an API last resort.')
  }).default({ enabled: true, providers: [], presets: true, optIn: [], dirs: [], localProbe: true, prepaid: ['deepseek-account'] })
    .description('Provider hub. A descriptor whose id is claimed by a legacy subscription route stays with that route.'),
  presets: z.object({
    ...fullOnly(() => ({ anthropic: z.boolean().default(true).description('Enable the Anthropic subscription preset.') })),
    xai: z.boolean().default(true).description('Enable the xAI subscription preset.'),
    openai: z.boolean().default(true).description('Enable the ChatGPT-plan subscription preset.'),
    antigravity: z.boolean().default(false).description('Enable the Antigravity preset (account-level TOS risk).')
  }).default({ ...fullOnly(() => ({ anthropic: true })), xai: true, openai: true, antigravity: false })
    .description('Per-provider preset overrides; the policy default applies when a value is absent.'),
  pool: z.object({
    enabled: z.boolean().default(true)
      .description('Register the "pool" route: one model per pool, failing over to the next member when one is rate limited, out of quota or down.'),
    rescue: z.union([z.const('always'), z.const('tools'), z.const('metered')]).default('always')
      .description(`When a cut answer may continue on the next member: always; tools only when the cut fell inside a tool call; ${FULL
        ? 'metered only when re-sending the prompt costs at most rescueBudgetShare of the plan window and the member has room (without an estimate it continues).'
        : 'metered needs a price in a share of a plan window, which this edition never has, so it continues like always.'}`),
    cacheSafe: z.boolean().default(true)
      .description(FULL
        ? 'Inside a tool loop keep the session on the member whose prompt cache is warm, although its plan is nearly spent; a rate limit still fails over.'
        : 'No effect in this edition: no route reports a plan as almost spent. A session keeps its member unless that member is cooling, is an API member past the monthly cap, or is named by an announced incident more severely than another member (statusFeeds; README, Announced incidents).'),
    halfJson: z.union([z.const('off'), z.const('read-only'), z.const('all')]).default('read-only')
      .description('A cut inside a tool call\'s JSON: read-only closes or regenerates calls of read-only tools only, all of every tool, off never; the step then ends with the call whole.'),
    rescueBudgetShare: z.number().default(0.01)
      .description(FULL
        ? 'The most a metered rescue may cost, as a share of the plan window (0.01 = 1 %).'
        : 'Only metered reads this, and it has no price to check against in this edition.'),
    continuation: z.boolean().default(true)
      .description('When a member fails after its answer started, keep what was shown: complete tool calls end the step, otherwise the next member continues the text from where it stopped.')
  }).default({ enabled: true, continuation: true }),
  pools: z.array(z.object({
    id: z.string().description('Model id under the pool route, for example "auto".'),
    name: z.string().default('').description('Display name in the model picker.'),
    members: z.array(z.string()).description('Ordered "provider/model" entries; any registered harness route may be a member. "provider@slot/model" pins a subscription member to one named account of yours.'),
    routing: z.union([z.const('balanced'), z.const('fastest'), z.const('cheapest'), z.const('quota'), z.const('cheapest-adequate')]).description(`Member ordering policy once health/latency signals exist; balanced is the default. cheapest-adequate orders available members by estimated list-price cost per call, subscriptions ${FULL ? 'with plan room ' : ''}counting as 0.`),
    monthlyCapUsd: z.number().description('Optional monthly budget in USD for members billed to an API key; once their list-price value this month reaches it, they are only the last resort.')
  })).default(DEFAULT_POOLS.map(pool => ({ id: pool.id, name: pool.name, members: [...pool.members] })))
    .description('Failover pools. Members without a credential or route are skipped.'),
  // Only the subscription module reads these three: the API-key route sends no
  // cache markers and no thinking display, so the public schema does not offer them.
  ...fullOnly(() => ({
    claudeThinkingDisplay: z.union([z.const('summarized'), z.const('omitted')]).default('summarized')
      .description('How Claude adaptive thinking blocks are returned: summarized (visible in UI) or omitted (encrypted signature only).'),
    claudeCacheTtl: z.union([z.const('auto'), z.const('5m'), z.const('1h')]).default('auto')
      .description('Claude prompt-cache lifetime: auto = 1 hour for conversation turns and 5 minutes for auxiliary requests, or a fixed 5m / 1h.')
  })),
  // The fit check and the budgets price a call in a share of a plan window, which
  // needs a learned plan rate. The public routes report windows through generic
  // rate-limit headers only, the learner drops those, and no window gets a rate
  // (lib/plan-rate.js), so neither could ever act and the public schema omits them.
  ...fullOnly(() => ({
    claudeFitCheck: z.union([z.const('off'), z.const('warn'), z.const('enforce')]).default('warn')
      .description('Before a request goes to a plan member, compare the least its prompt can cost with what the plan window has left: warn counts it, enforce skips that member, off never estimates.')
  })),
  ...fullOnly(() => ({
    claudeMeterRouting: z.union([z.const('auto'), z.const('off')]).default('auto')
      .description('Whether the learned plan meter steers the plan share, the calls-left count and pool parking (auto), or is only shown, with every routing figure on the API list price (off).')
  })),
  ...fullOnly(() => ({
    claudeSecondBreakpoint: z.boolean().default(true)
      .description('Stamp a fourth prompt-cache breakpoint on the previous user turn so tool loops stay inside Anthropic\'s 20-position lookback. Turned off per account and model once the provider rejects it.')
  })),
  planPrices: z.object({
    ...fullOnly(() => ({ anthropic: z.number().default(0).description('Monthly price of the Claude plan in USD; 0 shows the API value without a ratio.') })),
    xai: z.number().default(0).description('Monthly price of the Grok plan in USD.'),
    openai: z.number().default(0).description('Monthly price of the ChatGPT plan in USD.')
  }).default({ ...fullOnly(() => ({ anthropic: 0 })), xai: 0, openai: 0 })
    .description('What each subscription costs per month, to compare with the API list-price value of its use.'),
  edition: z.union([z.const('private'), z.const('public')]).default('private')
    .description('Edition. The public value ships without the Claude subscription route; a row can narrow a private build to public but never the other way.'),
  roiExtraProviders: z.array(z.string()).default([])
    .description(`Further route ids to count on the ROI card besides the subscriptions (${FULL ? 'anthropic, ' : ''}xai, openai).`),
  ...fullOnly(() => ({ budgets: z.object({
    default: z.object({
      window: z.union([z.const('5h'), z.const('7d')]).default('5h').description('Plan window the share is taken from.'),
      share: z.number().description('Share of the window, 0.02 = 2 %; must be above 0 and at most 1.'),
      action: z.union([z.const('warn'), z.const('block')]).default('warn').description('warn marks the turn from 80 % on; block also takes the account out of the pool once the share is spent.')
    }).description('Budget for every session (or, without one, every purpose) that has no entry of its own. Leave unset for none.'),
    sessions: z.array(z.object({
      id: z.string().description('DSH session id.'),
      window: z.union([z.const('5h'), z.const('7d')]).default('5h').description('Plan window the share is taken from.'),
      share: z.number().description('Share of the window, 0.02 = 2 %; must be above 0 and at most 1.'),
      action: z.union([z.const('warn'), z.const('block')]).default('warn').description('warn marks the turn from 80 % on; block also takes the account out of the pool once the share is spent.')
    })).default([]).description('Budgets for single sessions; a session entry wins over its purpose and the default.'),
    purposes: z.array(z.object({
      id: z.string().description('Call purpose, such as background for titles and compaction.'),
      window: z.union([z.const('5h'), z.const('7d')]).default('5h').description('Plan window the share is taken from.'),
      share: z.number().description('Share of the window, 0.02 = 2 %; must be above 0 and at most 1.'),
      action: z.union([z.const('warn'), z.const('block')]).default('warn').description('warn marks the turn from 80 % on; block also takes the account out of the pool once the share is spent.')
    })).default([]).description('Budgets for call purposes; a purpose entry wins over the default.')
  }).default({ sessions: [], purposes: [] })
    .description('Per-agent shares of a plan window, counted in the plan ledger. A missing or learning plan meter always allows; budgets apply to this plugin\'s hub routes and pools, not to serve or legacy routes.') })),
  statusFeeds: z.object({
    enabled: z.boolean().default(false)
      .description('Poll the providers\' Statuspage summaries and try members with an announced incident last. Off by default; on, it sends one GET per source and interval. A status page lags the outage it reports.'),
    intervalSeconds: z.number().default(60)
      .description('Seconds between two polls (at least 10).'),
    sources: z.object({
      anthropic: z.string().default(''),
      openai: z.string().default(''),
      xai: z.string().default('')
    }).default({ anthropic: '', openai: '', xai: '' })
      .description('Summary URL per provider (https only); empty = the provider\'s public status page.')
  }).default({ enabled: false, intervalSeconds: 60, sources: { anthropic: '', openai: '', xai: '' } })
    .description('Announced provider incidents as a routing hint; a real error still fails over.'),
  alerts: z.object({
    url: z.string().default('')
      .description('ntfy topic URL or generic webhook that receives a POST when a route locks; empty = off (DSH_NTFY_URL applies then).'),
    token: z.string().default('')
      .description('Credential ref name of the bearer token (resolved like API key refs), never the token itself; empty = no Authorization header.'),
    minIntervalMinutes: z.number().default(DEFAULT_MIN_INTERVAL_MINUTES)
      .description('Minimum minutes between two alerts for the same event and provider/pool.'),
    events: z.array(z.union([z.const('quota'), z.const('overage'), z.const('blocked'), z.const('auth'), z.const('pool-exhausted'), z.const('meter-drift')])).default([...ALERT_EVENTS])
      .description(`Which events are sent: quota (plan window spent), ${FULL ? 'overage (calls draw from billed extra usage, once per billing boundary), ' : ''}blocked (account-level block), auth (sign-in needed), pool-exhausted${FULL ? ', meter-drift (the plan changed how it weighs a token class, once a day per class)' : ''}.`)
  }).default({ url: '', token: '', minIntervalMinutes: DEFAULT_MIN_INTERVAL_MINUTES, events: [...ALERT_EVENTS] })
    .description('Optional push alerts when a route locks. Messages carry provider/pool, model, window, reset time and error code only.')
})

/** How often the same plan-usage warning may repeat in the log. */
const RATE_LIMIT_WARN_INTERVAL_MS = 30 * 60 * 1000

/** The context of the running plugin, for services the adapter resolves lazily. */
let activeContext

/**
 * @param {any} ctx
 * @param {string} name
 */
function service(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

const AboAdapter = createAboAdapterClass({
  LlmAdapter,
  LlmError,
  attributionHeaders,
  resolveAttachments: () => service(activeContext, 'attachments')
})

const HubAdapter = createHubAdapterClass({
  LlmAdapter,
  LlmError,
  resolveAttachments: () => service(activeContext, 'attachments'),
  projectImages: projectImagesForTextModel
})

/** How often keyless loopback endpoints are probed while the plugin runs. */
const LOCAL_PROBE_INTERVAL_MS = 60 * 1000

/** How often a grant close to its expiry is renewed before a request needs it. */
const REFRESH_SOON_INTERVAL_MS = 60 * 1000

/** The user descriptor directory that is read on top of the bundled registry. */
export function userDescriptorDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'providers.d')
}

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
function sameSet(a, b) {
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

/**
 * Change this plugin's own row in the profile through DSH's config editor,
 * which validates the whole config, writes the profile patch and reloads the
 * plugin. Only the row whose fiber is ours is written, never one found by name.
 *
 * @param {any} ctx
 * @param {(current: Record<string, any>) => Record<string, any>} change
 */
export async function editOwnConfig(ctx, change) {
  const editor = service(ctx, 'configEditor')
  if (!editor || typeof editor.entries !== 'function' || typeof editor.edit !== 'function') {
    throw new Error('the profile editor is not available')
  }
  const fiber = ctx.fiber
  const holds = (held) => held !== undefined && held !== null && (held === fiber || held.ctx?.fiber === fiber)
  const mine = editor.entries().filter(entry => holds(entry?.fiber))
  if (mine.length !== 1) throw new Error('this plugin row was not found in the profile')
  await editor.edit(mine[0], (current) => change(current && typeof current === 'object' ? current : {}))
}

/**
 * The grant store's record backend over the harness credential service. Its
 * `modifyRecord` is the exclusive, cross-process write path the store's
 * refresh relies on; refs are read and removed only to migrate 0.2–0.4 grants.
 *
 * @param {any} credentials `ctx.credentials`
 * @returns {import('./lib/credentials.js').RecordBackend}
 */
export function credentialRecords(credentials) {
  const keyOf = (/** @type {string} */ name) => {
    const slash = name.indexOf('/')
    return credentialKey(name.slice(0, slash), name.slice(slash + 1))
  }
  return {
    read: (name) => credentials.readRecord(keyOf(name)),
    modify: (name, mutate) => credentials.modifyRecord(keyOf(name), mutate),
    async remove(name) {
      await credentials.deleteRecord(keyOf(name))
    },
    async readRef(name) {
      try {
        const hit = await credentials.resolve(credentialRef(name))
        return hit && hit.value ? String(hit.value) : undefined
      } catch {
        return undefined
      }
    },
    async unsetRef(name) {
      await credentials.unset(credentialRef(name))
    }
  }
}

/**
 * The unthrottle row config, as `Config` accepts it and the registration code
 * reads it. Values arrive after schema validation, so every field is optional
 * here and its default lives in the schema.
 *
 * @typedef {object} PluginConfig
 * @property {Record<string, { enabled?: boolean }>} [providers]
 * @property {'hub'|'legacy'} [routes]
 * @property {{ enabled?: boolean, providers?: string[], presets?: boolean, optIn?: string[], dirs?: string[], localProbe?: boolean, prepaid?: string[] }} [hub]
 * @property {Record<string, boolean>} [presets]
 * @property {{ enabled?: boolean, continuation?: boolean, rescue?: 'always'|'tools'|'metered', rescueBudgetShare?: number, halfJson?: 'off'|'read-only'|'all', cacheSafe?: boolean }} [pool]
 * @property {{ enabled?: boolean, intervalSeconds?: number, sources?: { anthropic?: string, openai?: string, xai?: string } }} [statusFeeds]
 * @property {Array<{ id: string, name?: string, members: string[], routing?: string, monthlyCapUsd?: number }>} [pools]
 * @property {'summarized'|'omitted'} [claudeThinkingDisplay]
 * @property {'auto'|'5m'|'1h'} [claudeCacheTtl]
 * @property {'auto'|'off'} [claudeMeterRouting]
 * @property {'off'|'warn'|'enforce'} [claudeFitCheck]
 * @property {{ default?: any, sessions?: any[], purposes?: any[] }} [budgets]
 * @property {boolean} [claudeSecondBreakpoint]
 * @property {Record<string, number>} [planPrices]
 * @property {'private'|'public'} [edition]
 * @property {string[]} [roiExtraProviders]
 * @property {object} [alerts]
 * @property {{ acknowledged?: string[] }} [compliance]
 */

/**
 * Register one LLM route per subscription provider that is enabled in the
 * row's config and has a grant record. Grants from 0.2–0.4 are moved into
 * records first; a record written later (a CLI sign-in) registers its route
 * without a restart.
 *
 * @param {any} ctx
 * @param {PluginConfig} [config]
 */
export async function apply(ctx, config = {}) {
  activeContext = ctx
  // Build-time edition, narrowed (never widened) by the row's own setting.
  const edition = resolveEdition(BUILD_EDITION, config?.edition)
  if (edition === 'public') ctx.logger?.info?.('[unthrottle] public edition: no Claude subscription route, no Claude sign-in')
  // One list for the flow and the tile flag: a button must never offer what the host refuses.
  /** @type {string[]} */
  const signedIn = subscriptionProviders(SIGNIN_PROVIDERS, edition)
  const records = credentialRecords(ctx.credentials)
  // Named accounts are stored beside the default grant; the index decides which
  // slot a provider reads. Without it the store behaves as before.
  const accounts = createAccountIndex(accountsPath(process.env.DSH_HOME || join(homedir(), '.dsh')))
  const keys = createKeySource({ credentials: ctx.credentials, toRef: credentialRef })
  // Push alerts when a route locks; off unless a target URL is configured.
  const notifier = createNotifier({
    config: config?.alerts,
    resolveToken: async (ref) => (await keys.resolve(ref))?.value,
    log: (message) => ctx.logger?.warn?.(message)
  })
  const usage = createUsageTracker()
  // What one percent of each plan window is worth in list-price dollars,
  // learned from consecutive readings and the calls in between.
  const planRates = createPlanRateLearner({ path: planRatePath(), routing: config?.claudeMeterRouting === 'off' ? 'off' : 'auto' })
  void planRates.load()
  ctx.effect?.(() => () => { void planRates.close() })
  // One row per served call, in the plan's own unit; the header readings
  // reconcile it against what the plan reports.
  const ledger = createLedger({ path: ledgerPath() })
  // The meter's ready fits per account and window, to see a plan change its weights.
  const driftBook = createDriftBook({ path: driftPath() })
  void driftBook.load()
  ctx.effect?.(() => () => { void driftBook.flush() })
  // Announced incidents, polled only when the row config turns the feed on.
  const statusFeed = config?.statusFeeds?.enabled === true
    ? createStatusFeed({
        sources: Object.fromEntries(Object.entries(DEFAULT_STATUS_SOURCES).map(([provider, url]) => [provider, String(config.statusFeeds?.sources?.[/** @type {'anthropic'|'openai'|'xai'} */ (provider)] || url)])),
        intervalMs: Math.max(10, Number(config.statusFeeds?.intervalSeconds) || 60) * 1000
      })
    : undefined
  if (statusFeed) {
    statusFeed.start()
    ctx.effect?.(() => () => statusFeed.stop())
  }
  void ledger.load()
  ctx.effect?.(() => () => { void ledger.flush() })
  // Per-agent plan budgets over the ledger; without config every check allows.
  const budgetBook = createBudgetBook({ config: config?.budgets, ledger, usage })
  // The prompt fit check; off builds nothing, so the estimator never runs.
  // The public schema has no such key and no window there gets a rate, so the check could only allow.
  const fitGate = createFitCheck({ mode: FULL ? config?.claudeFitCheck ?? 'warn' : 'off', usage, planRates })
  // Which segment of a Claude request broke the prompt cache, per conversation;
  // the same book keeps the fourth breakpoint state and what it saved.
  const cacheBreaks = createCacheBreakBook({ secondBreakpoint: config?.claudeSecondBreakpoint !== false })
  const noteCacheReport = (/** @type {string} */ account, /** @type {any} */ report) => {
    // Every report counts toward the write lifetimes, with or without a session.
    cacheBreaks.noteWrites({ account, requested: report?.cacheTtl, model: report?.model, split: report?.writeSplit })
    const key = conversationKey(account, report)
    if (!key) return
    cacheBreaks.observe({
      key,
      account,
      model: report?.model || '',
      shape: report?.shape,
      usage: report?.usage,
      ttlMs: report?.cacheTtl === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000,
      ...(Number.isFinite(report?.startedAt) ? { startedAt: report.startedAt } : {}),
      ...(report?.writeSplit ? { writeSplit: report.writeSplit } : {}),
      ...(typeof report?.sessionId === 'string' ? { sessionId: report.sessionId } : {}),
      ...(typeof report?.purpose === 'string' ? { purpose: report.purpose } : {}),
      ...(report?.secondMarker === true ? { secondMarker: true } : {})
    })
  }
  /** A new plan reading of an account also feeds the learned rate. */
  const notePlanReading = (/** @type {string} */ account, /** @type {any} */ headers) => {
    if (usage.record(account, headers)) {
      planRates.reading(account, usage.get(account))
      ledger.reading(account, usage.get(account))
      noteDrift(account)
    }
  }
  /** A plan whose learned class weights moved is announced once a day per class. */
  const noteDrift = (/** @type {string} */ account) => {
    try {
      const reading = usage.get(account)
      if (!reading) return
      let stored = false
      for (const entry of planRates.estimate(account, reading)) {
        if (!entry?.meter || !driftBook.observe({ account, window: String(entry.window), report: entry.meter })) continue
        stored = true
        const result = driftBook.drift({ account, window: String(entry.window) })
        if (!result.changed || !driftBook.alertDue({ account, window: String(entry.window), class: result.class })) continue
        const [provider, slot] = account.split('@')
        void notifier.notify({ type: 'meter-drift', provider, ...(slot ? { account: slot } : {}), window: String(entry.window), class: result.class, from: result.from, to: result.to })
      }
      // Within the hour a fit only replaces the newest snapshot; the file is
      // written when a new hourly snapshot opens and when the plugin stops.
      if (stored && driftBook.pending()) void driftBook.flush()
    } catch {
      // drift is a report, never part of a call
    }
  }
  /** A spent plan window gets its window name and reset time from the last reading. */
  const raiseAlert = (/** @type {any} */ event) => {
    if (event?.type === 'quota') {
      const seen = usage.get(event.provider)
      const window = seen?.windows?.[0]?.window
      const resetAt = seen?.resetAt || (Number.isFinite(event.retryAfterMs) ? Date.now() + event.retryAfterMs : undefined)
      return notifier.notify({ ...event, ...(window ? { window } : {}), ...(resetAt ? { resetAt } : {}) })
    }
    return notifier.notify(event)
  }
  // The plan headers repeat the same overage reading on every call; only a new
  // billing boundary is news, so the gate remembers the last one per account.
  const overageGate = createOverageGate()
  const noteOverage = (/** @type {string} */ key) => {
    const event = overageGate.event(key, usage.get(key))
    if (event) void notifier.notify(event)
  }
  const store = new GrantStore({ records, accounts, edition, onAlert: raiseAlert })
  // API list-price value of what each subscription served this month.
  const roi = createRoiLedger({ path: roiPath() })
  void roi.load()
  // Only subscriptions (and routes the user lists) belong on the ROI card.
  const roiProviders = new Set(['anthropic', 'xai', 'openai', ...((config?.roiExtraProviders || []).filter(id => typeof id === 'string'))])
  // Calls paid by an API key are kept as well, so a pool's monthlyCapUsd can be
  // held against them; the ROI card still lists roiProviders only.
  const recordUsage = (provider, model, used, extra) => {
    let billing
    try {
      billing = hub && typeof hub.billingOf === 'function' ? hub.billingOf({ provider }) : undefined
    } catch {
      billing = undefined
    }
    if (roiProviders.has(provider) || billing === 'api') roi.record(provider, model, used, billing ? { ...extra, billing } : extra)
    // A pinned pool member names its account; plain routes use the provider's.
    const account = typeof extra?.account === 'string' && extra.account ? extra.account : provider
    const usd = listPrice(provider, model, used, extra || {})
    if (usd === undefined) planRates.unpriced(account)
    // Background calls (titles, compaction) count toward the rate but not
    // toward the size of "a call" that calls-left is measured in.
    // The token classes feed the meter calibration (lib/meter.js).
    else planRates.cost(account, usd, { background: typeof extra?.purpose === 'string' && extra.purpose !== '', classes: tokenClasses(provider, model, used, extra || {}) })
    try {
      bookUsage({ provider, model, used, extra: extra || {}, ledger, planRates, usage })
    } catch {
      // statistics only
    }
  }
  ctx.effect?.(() => () => { void roi.flush() })
  // A provider JSON body above the 1 MiB cap is dropped; say so instead of
  // leaving a silently shorter model list.
  ctx.effect?.(() => onJsonTruncated((message) => ctx.logger?.warn?.(`[unthrottle] ${message}`)))
  /** Last plan headers each provider answered with, recorded for the cockpit. */

  let lastWarning = { text: '', at: 0 }
  const adapter = new AboAdapter(store, {
    edition,
    claudeThinkingDisplay: config?.claudeThinkingDisplay || 'summarized',
    claudeCacheTtl: config?.claudeCacheTtl || 'auto',
    onUsage: recordUsage,
    onCacheReport: noteCacheReport,
    secondBreakpoint: (account, model) => cacheBreaks.secondMarker(account, model),
    onSecondBreakpointRejected: (account, model, reason) => cacheBreaks.rejectSecondMarker(account, model, reason),
    onRateLimit: (provider, headers) => {
      notePlanReading(provider, headers)
      noteOverage(provider)
      const warning = rateLimitWarning(headers)
      if (!warning) return
      const now = Date.now()
      if (warning === lastWarning.text && now - lastWarning.at < RATE_LIMIT_WARN_INTERVAL_MS) return
      lastWarning = { text: warning, at: now }
      ctx.logger?.warn?.(`[unthrottle] ${warning}`)
    }
  })

  try {
    const { moved, dropped } = await migrateRecordScope({ records, providers: CREDENTIAL_PROVIDERS })
    if (moved.length) ctx.logger?.info?.(`[unthrottle] moved grants from ${LEGACY_RECORD_SCOPE}/ to ${RECORD_SCOPE}/: ${moved.join(', ')}`)
    if (dropped.length) ctx.logger?.info?.(`[unthrottle] removed superseded ${LEGACY_RECORD_SCOPE}/ records: ${dropped.join(', ')}`)
  } catch (error) {
    ctx.logger?.warn?.(`[unthrottle] record scope migration failed, run "node bin/login.mjs migrate" with DSH closed: ${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    const { migrated, cleaned } = await migrateLegacyGrants({
      records,
      providers: CREDENTIAL_PROVIDERS,
      legacyFile: legacyGrantFile(),
      log: (message) => ctx.logger?.warn?.(`[unthrottle] ${message}`)
    })
    if (migrated.length) ctx.logger?.info?.(`[unthrottle] moved grants into credential records: ${migrated.join(', ')}`)
    if (cleaned.length) ctx.logger?.info?.(`[unthrottle] removed legacy grant copies: ${cleaned.join(', ')}`)
  } catch (error) {
    ctx.logger?.warn?.(`[unthrottle] legacy grant migration failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  /** @type {Set<string>} */
  const legacyRegistered = new Set()
  let legacyChain = Promise.resolve()
  const registerLegacy = (/** @type {boolean} */ logMissing) => {
    legacyChain = legacyChain.then(async () => {
      const { withGrant, withoutGrant, needsAck } = await routeSelection(store, config)
      const added = withGrant.filter(provider => !legacyRegistered.has(provider))
      if (added.length) {
        ctx.effect(() => {
          const dispose = ctx.llm.registerAdapter(added, adapter)
          for (const provider of added) legacyRegistered.add(provider)
          return () => {
            for (const provider of added) legacyRegistered.delete(provider)
            if (typeof dispose === 'function') dispose()
          }
        })
        ctx.logger?.info?.(`[unthrottle] subscription routes registered: ${added.join(', ')}`)
      }
      if (logMissing) {
        for (const provider of needsAck) {
          ctx.logger?.info?.(`[unthrottle] ${provider} subscription route waits for your acknowledgement; add ${patchLine(provider)} to the unthrottle row config`)
        }
        for (const provider of withoutGrant) {
          ctx.logger?.info?.(`[unthrottle] ${provider} is enabled but has no grant; run "node bin/login.mjs login ${provider}"`)
        }
      }
    }).catch(error => {
      ctx.logger?.warn?.(`[unthrottle] route registration failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return legacyChain
  }

  const useLegacy = config?.routes === 'legacy'
  const { pools, issues: poolIssues } = config?.pool?.enabled === false
    ? { pools: [], issues: [] }
    : normalizePools(config?.pools ?? DEFAULT_POOLS.map(pool => ({ ...pool, members: [...pool.members] })))
  for (const issue of poolIssues) ctx.logger?.warn?.(`[unthrottle] ${issue}`)

  // Declared before the hub adapter: its onTurn callback can fire during the
  // first registry sync, so the ledger and latency book must already exist.
  // What the Web half reports about its own slots, so the agent can verify the page.
  const clientReports = createClientReports()
  // Which route served each model call, per session, for the tag under a turn.
  const turnLedger = createTurnLedger()
  // Time to the first streamed chunk per provider, for the ROI card.
  const latency = createLatencyBook()
  // Which members answered and which failed, for the health signals: only the
  // last 15 minutes count, so an outage that ended hours ago stops ranking a
  // healthy member as unreliable.
  const health = createHealth()
  const recordOutcome = (provider, ok) => health.record(provider, ok)
  const failureRateOf = (provider) => health.failureRate(provider)
  const forecastMinutesOf = (provider) => {
    const snapshot = usage.get(provider)
    if (!snapshot) return undefined
    const forecast = forecastFull(usage.history(provider), Date.now())
    return forecast && Number.isFinite(forecast.minutes) ? forecast.minutes : undefined
  }
  const healthOf = (provider) => {
    const entry = {}
    const p95 = latency.p95(provider)
    if (p95 !== undefined) entry.latencyP95 = p95
    const failureRate = failureRateOf(provider)
    if (failureRate !== undefined) entry.failureRate = failureRate
    const utilization = planUtilizationOf(usage.get(provider))
    if (utilization !== undefined) entry.planUtilization = utilization
    return Object.keys(entry).length ? entry : undefined
  }
  /**
   * The share of its fullest plan window one call used, once the rate of that
   * window is learned: list price of the call over the learned dollars per percent.
   * @param {any} turn
   */
  const planShareOf = (turn) => {
    try {
      const served = typeof turn?.servedBy === 'string' ? parseMember(turn.servedBy) : undefined
      if (!served || !turn.usage) return {}
      const account = memberAccount(served)
      const window = usage.get(account)?.windows?.[0]?.window
      if (!window) return {}
      const extra = served.provider === 'anthropic'
        ? {
            cacheTtl: resolveCacheTtl(config?.claudeCacheTtl || 'auto', turn.purpose),
            // The split the provider reported when it reported one; the asked TTL
            // only prices a write whose real lifetime went unreported.
            ...(turn.cacheWriteSplit ? { cacheWriteSplit: turn.cacheWriteSplit } : {})
          }
        : {}
      const usd = listPrice(served.provider, served.model, turn.usage, extra)
      // The meter weighs the call's own token classes while it is in use.
      const classes = tokenClasses(served.provider, served.model, turn.usage, extra)
      const share = usd === undefined ? undefined : planRates.shareOf(account, window, usd, classes)
      return share === undefined ? {} : { planShare: { window, share } }
    } catch {
      return {}
    }
  }
  // The pool sorts with the same signals the page shows.
  const routingLedger = new RoutingLedger()

  const poolStatus = createPoolStatus()
  /** @type {any} */ let hubRegistry = { descriptors: [], errors: [] }
  /** @type {any} */ let hub = null
  if (config?.hub?.enabled !== false) {
    try {
      hubRegistry = await loadRegistry({ overrides: [userDescriptorDir(), ...(config?.hub?.dirs || [])] })
      for (const issue of hubRegistry.errors) ctx.logger?.warn?.(`[unthrottle] ${issue.message}`)
      hub = new HubAdapter(hubRegistry.descriptors, {
        edition,
        config,
        store,
        keys,
        pools,
        runtime: ctx.llm,
        claudeThinkingDisplay: config?.claudeThinkingDisplay || 'summarized',
        claudeCacheTtl: config?.claudeCacheTtl || 'auto',
        poolContinuation: config?.pool?.continuation !== false,
        rescuePolicy: config?.pool?.rescue ?? 'always',
        halfJson: config?.pool?.halfJson ?? 'read-only',
        cacheSafe: config?.pool?.cacheSafe !== false,
        ...(statusFeed ? { statusOf: (/** @type {string} */ provider, /** @type {string} */ model) => statusFeed.stateOf(provider, model) } : {}),
        ...(typeof config?.pool?.rescueBudgetShare === 'number' ? { rescueBudgetShare: config.pool.rescueBudgetShare } : {}),
        onCacheReport: noteCacheReport,
        secondBreakpoint: (account, model) => cacheBreaks.secondMarker(account, model),
        onSecondBreakpointRejected: (account, model, reason) => cacheBreaks.rejectSecondMarker(account, model, reason),
        // Learned calls left keep a plan for the conversation before its
        // share alone would say so; an expired or foreign reading says nothing.
planCallsLeft: (account) => {
          const reading = usage.get(account)
          return callsLeftOf(reading, planUtilizationOf(reading) !== undefined, reading ? planRates.estimate(account, reading) : [], Date.now())
        },
        budgetCheck: (input) => budgetBook.check(input),
        ...(fitGate ? { fitCheck: (member, options) => fitGate.check(member, options), onFit: (action, count) => fitGate.note(action, count) } : {}),
        // A failed attempt's or a continuation's plan share, for the rescue on the turn.
        priceOf: ({ provider, model, usage: used, account }) => shareOfCall({ provider, model, used, account, planRates, usage }),
        // A failed attempt's usage goes to the ledger only; the ROI card counts served calls.
        onAttemptUsage: (provider, model, used, extra) => {
          try {
            // An estimate is booked in the prompt class the account's learned
            // meter weighs least, so it never charges a budget more than the
            // attempt can have used.
            let booked = used
            let bookedExtra = extra
            if (extra?.estimated && typeof used?.cacheReadTokens === 'number') {
              const account = typeof extra.account === 'string' && extra.account ? extra.account : provider
              const reading = usage.get(account)
              const meter = reading ? planRates.estimate(account, reading)[0]?.meter : undefined
              const cheapest = cheapestPromptUsage(used.cacheReadTokens, meter)
              booked = cheapest.usage
              bookedExtra = { ...extra, ...(cheapest.cacheTtl ? { cacheTtl: cheapest.cacheTtl } : {}) }
            }
            bookUsage({ provider, model, used: booked, extra: bookedExtra, ledger, planRates, usage })
          } catch {
            // statistics only
          }
        },
        onRateLimit: (provider, headers) => {
          notePlanReading(provider, headers)
          noteOverage(provider)
          // A changed plan band updates the model-picker badge of its route.
          hub?.notePlanReading?.(provider)
          const warning = rateLimitWarning(headers)
          if (!warning) return
          const now = Date.now()
          if (warning === lastWarning.text && now - lastWarning.at < RATE_LIMIT_WARN_INTERVAL_MS) return
          lastWarning = { text: warning, at: now }
          ctx.logger?.warn?.(`[unthrottle] ${warning}`)
        },
        onTurn: (turn) => {
          turnLedger.record({ ...turn, ...planShareOf(turn) })
          const signals = turnSignals(turn)
          if (signals.provider && Number.isFinite(turn.ttftMs)) latency.record(signals.provider, turn.ttftMs)
          if (signals.provider) recordOutcome(signals.provider, turn.ok === true)
          for (const failed of signals.failed) recordOutcome(failed, false)
        },
        onUsage: recordUsage,
        // The fullest plan window each subscription last reported; a spent or
        // rejected status counts as full.
        planUtilization: (provider, model) => planUtilizationOf(usage.get(provider), Date.now(), model),
        // The badge also shows which plan window is the fullest and whether it
        // draws on extra usage, so the adapter reads the whole snapshot.
        planReading: (provider) => usage.get(provider),
        signals: {
          latencyP95: (provider) => latency.p95(provider),
          forecastMinutes: (provider) => forecastMinutesOf(provider),
          failureRate: (provider) => failureRateOf(provider)
        },
        decisions: routingLedger,
        onAlert: raiseAlert,
        // The host re-reads a route's model listing on this event; the adapter
        // keeps the choice of when to ask, so it stays host-agnostic.
        onModelsChanged: (provider) => {
          try {
            ctx.emit?.('llm/models-updated', provider)
          } catch {
            // the listing refreshes on the next event
          }
        },
        // A route whose key resolves bills that key even when it has a preset.
        isKeyed: (id) => liveKeyed.has(id),
        apiSpendUsd: (providers) => roi.apiSpendUsd(providers),
        onPoolEvent: (pool, event) => {
          hub?.notePoolCooling?.()
          const changed = poolStatus.record(pool, event)
          if (event.type === 'served') {
            if (changed) ctx.logger?.info?.(`[unthrottle] pool ${pool}: served by ${event.member.key}`)
            return
          }
          if (event.type === 'salvaged') {
            ctx.logger?.info?.(`[unthrottle] pool ${pool}: ${event.member.key} ${event.failure.code} after complete tool calls; ending the step with them`)
            return
          }
          if (event.type !== 'failover') return
          const seconds = Math.round((event.cooldownMs || 0) / 1000)
          const action = event.continued ? 'continuing on' : 'trying'
          ctx.logger?.info?.(`[unthrottle] pool ${pool}: ${event.member.key} ${event.failure.code}${event.failure.status ? ` ${event.failure.status}` : ''}, cooling ${seconds} s${event.next ? `; ${action} ${event.next.key}` : ''}`)
        }
      })
    } catch (error) {
      ctx.logger?.warn?.(`[unthrottle] hub registry failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The pool badge timer must not outlive a reloaded plugin.
    ctx.effect?.(() => () => { hub?.dispose?.() })
  }

  const keyedDescriptors = hubRegistry.descriptors.filter(descriptor => descriptor.auth?.type === 'api-key')
  const localDescriptors = hubRegistry.descriptors.filter(descriptor => descriptor.auth?.type === 'none')
  const keyRefs = new Set(keyedDescriptors.map(descriptor => descriptor.auth.env))

  /** Routes the hub registration currently holds. */
  /** @type {Set<string>} */
  let hubRoutes = new Set()
  /** @type {any} */ let hubHandle = null
  /** @type {Set<string>} */
  let reachable = new Set()
  /** Last reported selection gaps, so a periodic sync does not repeat them. */
  let lastReport = ''
  /** Grant summaries and key state the cockpit snapshot is built from, refreshed by each sync. */
  /** @type {Map<string, any>} */
  const liveGrants = new Map()
  /** @type {Map<string, Array<{ slot: string, label: string, active: boolean }>>} */
  const liveAccounts = new Map()
  /** @type {Set<string>} */
  let liveKeyed = new Set()
  /** @type {Map<string, string>} descriptor id -> key source ('store' | 'env') */
  const liveKeySources = new Map()
  /** The gaps the last route selection reported, for the cockpit's provider cards. */
  /** @type {{ needsOptIn?: readonly string[], skipped?: ReadonlyArray<{ id: string, reason: string }> }} */
  let lastSelection = { needsOptIn: [], skipped: [] }
  let hubChain = Promise.resolve()

  const syncHub = (/** @type {{ probe?: boolean, report?: boolean }} */ options = {}) => {
    hubChain = hubChain.then(async () => {
      if (!hub) return
      /** @type {Set<string>} */
      const grants = new Set()
      liveGrants.clear()
      for (const descriptor of hubRegistry.descriptors) {
        if (!descriptor.preset || grants.has(descriptor.preset.provider)) continue
        try {
          // The summary is what the cockpit shows: expiry and block state, never a token.
          const grant = await store.read(descriptor.preset.provider)
          if (!grant) continue
          grants.add(descriptor.preset.provider)
          liveGrants.set(descriptor.preset.provider, {
            ...(Number.isFinite(grant.expires) ? { expires: grant.expires } : {}),
            // When the sign-in itself ends; only a new sign-in moves that instant.
            ...(Number.isFinite(grant.refreshExpires) ? { refreshExpires: grant.refreshExpires } : {}),
            ...(grant.blocked ? { blocked: { reason: grant.blocked.reason, at: grant.blocked.at } } : {})
          })
        } catch {
          // A store read failure only means "no grant to hand to a preset".
        }
      }
      liveAccounts.clear()
      for (const provider of signedIn) {
        try {
          const list = await store.accountsOf(provider)
          if (list.length) liveAccounts.set(provider, list)
        } catch {
          // an unreadable account index means no named accounts
        }
      }
      /** @type {Set<string>} */
      const keyed = new Set()
      liveKeySources.clear()
      for (const descriptor of keyedDescriptors) {
        const hit = await keys.resolve(descriptor.auth.env)
        if (!hit) continue
        keyed.add(descriptor.id)
        // Where the key comes from (store or env), never the key itself.
        liveKeySources.set(descriptor.id, hit.source)
      }
      liveKeyed = keyed
      if (options.probe && config?.hub?.localProbe !== false) {
        const next = new Set()
        await Promise.all(localDescriptors.map(async (descriptor) => {
          if (await probeLocal(descriptor)) next.add(descriptor.id)
        }))
        reachable = next
      } else if (config?.hub?.localProbe === false) {
        reachable = new Set()
      }
      /** @type {Set<string>} */
      let foreign = new Set()
      try {
        foreign = new Set((ctx.llm.listProviders?.() || []).map(entry => entry.id).filter(id => !hubRoutes.has(id)))
      } catch {
        // Without a provider listing the registration below still refuses duplicates.
      }
      const selection = hubProviderRoutes({
        descriptors: hubRegistry.descriptors,
        reserved: useLegacy ? enabledProviders(config) : [],
        allow: config?.hub?.providers || [],
        config,
        grants: [...grants],
        keyed,
        reachable,
        optIn: config?.hub?.optIn || [],
        foreign,
        usePresets: useLegacy ? false : config?.hub?.presets !== false
      })
      const previousActive = new Set(hub.activeRoutes)
      lastSelection = selection
      hub.ownedRoutes = new Set(hubRoutes)
      const nextRoutes = new Set(selection.selected.map(descriptor => descriptor.id))
      hub.setActiveRoutes(nextRoutes)
      if (pools.length > 0 && !foreign.has(POOL_PROVIDER) && hub.poolsAvailable()) nextRoutes.add(POOL_PROVIDER)

      const report = JSON.stringify([selection.missingGrant, selection.needsOptIn, selection.skipped])
      if ((options.report || report !== lastReport) && options.report !== false) {
        lastReport = report
        if (selection.missingGrant.length) ctx.logger?.info?.(`[unthrottle] presets without a grant: ${selection.missingGrant.join(', ')}`)
        if (selection.needsOptIn.length) ctx.logger?.info?.(`[unthrottle] keys present but policy needs hub.optIn: ${selection.needsOptIn.join(', ')}`)
        for (const entry of selection.skipped) ctx.logger?.info?.(`[unthrottle] ${entry.id} skipped: ${entry.reason}`)
      }

      if (sameSet(nextRoutes, hubRoutes)) return
      const ids = [...nextRoutes]
      try {
        if (!hubHandle) {
          if (ids.length === 0) return
          hubHandle = ctx.llm.registerAdapter(ids, hub)
        } else {
          hubHandle.replace(ids)
        }
      } catch (error) {
        hub.setActiveRoutes(previousActive)
        ctx.logger?.warn?.(`[unthrottle] hub route registration failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      const added = ids.filter(id => !hubRoutes.has(id))
      const removed = [...hubRoutes].filter(id => !nextRoutes.has(id))
      hubRoutes = nextRoutes
      hub.ownedRoutes = new Set(nextRoutes)
      if (added.length) ctx.logger?.info?.(`[unthrottle] hub routes registered: ${added.join(', ')}`)
      if (removed.length) ctx.logger?.info?.(`[unthrottle] hub routes removed: ${removed.join(', ')}`)
    }).catch(error => {
      ctx.logger?.warn?.(`[unthrottle] hub route registration failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return hubChain
  }

  ctx.on('credentials/record-updated', (key) => {
    if (!String(key).startsWith(`${RECORD_SCOPE}/`)) return
    if (useLegacy) void registerLegacy(false)
    void syncHub()
  })
  ctx.on('credentials/reference-updated', (ref) => {
    if (keyRefs.has(String(ref))) void syncHub()
  })
  // Another adapter appearing or leaving changes which ids are free and which
  // foreign routes a pool can use. Our own replace() also lands here; the
  // follow-up sync then finds nothing to change.
  ctx.on('llm/adapters-updated', () => {
    void syncHub({ report: false })
  })
  // A failure the harness reports after a stream ended gets one repair from
  // this plugin: a rejected subscription grant is renewed once, and a pool
  // walks once more while another member is available. Everything else goes
  // to the next listener, so dsh-llm-retry keeps its own policy and backoff.
  const repair = createRepair({ book: hub?.cooldowns, store, pools, poolContinuation: config?.pool?.continuation !== false })
  ctx.on('agent/request-error', async (event, next) => {
    let decision
    try {
      decision = await repair(event)
    } catch {
      decision = undefined
    }
    return decision ?? next()
  })
  if (localDescriptors.length > 0 && config?.hub?.localProbe !== false) {
    ctx.effect(() => {
      const timer = setInterval(() => { void syncHub({ probe: true, report: false }) }, LOCAL_PROBE_INTERVAL_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    })
  }
  // Keep the access tokens ahead of their expiry so a request never waits for a
  // token exchange. A pass for a provider without a grant, a block or a recent
  // failure is a no-op, so the sweep costs one record read per provider.
  ctx.effect(() => {
    const providers = enabledProviders(config)
    // Accounts that pool members pin are renewed as well; the active account
    // of each provider is already covered by the plain pass.
    /** @type {Array<{ provider: string, slot: string }>} */
    const pinned = []
    for (const pool of pools) {
      for (const member of pool.members) {
        if (!member.slot || pinned.some(entry => entry.provider === member.provider && entry.slot === member.slot)) continue
        const descriptor = hubRegistry.descriptors.find(entry => entry.id === member.provider)
        const provider = descriptor?.preset?.provider
        if (provider && providers.includes(provider)) pinned.push({ provider, slot: member.slot })
      }
    }
    const timer = setInterval(() => {
      for (const provider of providers) void store.refreshSoon(provider)
      for (const entry of pinned) void store.refreshSoon(entry.provider, { slot: entry.slot })
    }, REFRESH_SOON_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  })
  if (useLegacy) await registerLegacy(true)
  await syncHub({ probe: true, report: true })

  // The cockpit: one exact route the plugin's own page reads and posts to. It
  // exists only where the profile carries a Web server, so a headless run
  // serves nothing; DSH answers these routes to owner peers alone.
  /**
   * Consumer-plan OAuth routes the row still has to acknowledge: the hub list
   * from its descriptors, the legacy list from lib/compliance.js. The public
   * edition has no such route and asks for nothing.
   */
  const unacknowledged = () => {
    /** @type {Set<string>} */
    const out = new Set()
    for (const descriptor of hubRegistry.descriptors) {
      if (presetNeedsAcknowledgement(descriptor, config)) out.add(descriptor.preset.provider)
    }
    for (const provider of enabledProviders(config)) {
      if (acknowledgementMissing(provider, config)) out.add(provider)
    }
    return [...out]
  }
  const buildStatusNow = () => withRoi(buildStatus(statusInput({
    descriptors: hubRegistry.descriptors,
    unacknowledged: unacknowledged(),
    hub,
    pools,
    poolStatus,
    grants: liveGrants,
    keyed: liveKeyed,
    reachable,
    selection: lastSelection,
    usage,
    // The learner answers nothing for a standard rate-limit window, so the
    // cockpit shows that window alone; the public edition shows no plan rate at
    // all, because it serves no Claude plan window that could be learned.
    planRates: FULL ? (account) => planRates.estimate(account, usage.get(account)) : undefined,
    ledger: () => ledger.summary(),
    budgets: () => budgetBook.status(),
    budgetProblems: budgetBook.budgets.problems,
    fit: () => (fitGate ? fitGate.status() : { state: 'off', warnings: 0, blocks: 0 }),
    drift: () => driftBook.status(),
    statusFeed: () => (statusFeed ? statusFeed.status() : []),
    cacheBreaks: cacheBreaks.recent(),
    cacheTtl: cacheBreaks.ttlSummary(),
    meterRouting: config?.claudeMeterRouting === 'off' ? 'off' : 'auto',
    secondBreakpoint: cacheBreaks.secondSummary(),
    warmCaches: cacheBreaks.warm(),
    latency: latency.summary(),
    accounts: liveAccounts,
    health: (provider) => healthOf(provider),
    poolDecision: (poolId) => routingLedger.poolDecision(poolId),
    keySources: liveKeySources,
    optIn: config?.hub?.optIn || [],
    // A terminal line only where this build can actually sign in.
    loginCommand: (provider) => (signedIn.includes(provider) ? `node "${LOGIN_SCRIPT}" login ${provider}` : undefined),
    // Which tiles can run the whole sign-in themselves; the terminal line stays.
    loginApp: (provider) => signedIn.includes(provider),
    // What the harness registered for us, the pool route included; the hub's
    // own active set holds descriptor routes only.
    activeRoutes: hubRoutes
  })))
  /** @param {any} status */
  function withRoi(status) {
    let next = status
    try {
      const summary = roi.summary(config?.planPrices || {})
      next = { ...next, roi: { ...summary, providers: summary.providers.filter(entry => roiProviders.has(entry.provider)) } }
    } catch {
      // the ROI card stays out of this snapshot
    }
    // Enabled flag, target host, last send and last error code; never the URL path or token.
    return { ...next, alerts: notifier.status() }
  }
  const actions = {
    async recheck() {
      await syncHub({ probe: true, report: true })
      // The tool can be gone on a host that changed its registries; the page
      // still needs to hear that instead of showing a clean cockpit.
      return { pools: pools.length, selfcheck: selfcheck() }
    },
    resetCooldowns() {
      const cleared = hub?.cooldowns ? hub.cooldowns.entries.size : 0
      // The streaks decide the next wait; clearing only the entries would let
      // the next failure start at the escalated length.
      hub?.cooldowns?.reset?.()
      return { cleared }
    }
  }
  // In-app sign-in from the provider tile; the grant goes straight into the store.
  const signIn = createSignIn({
    store,
    providers: signedIn,
    sync: () => syncHub({ report: false }),
    registrations: createRegistrations(),
    log: (message) => ctx.logger?.warn?.(`[unthrottle] ${message}`)
  })
  /** @type {string[]} */
  const servedRoutes = []
  let toolRegistered = false
  let toolWarningLogged = false
  const selfcheck = () => {
    let clientModule = 'unknown'
    try {
      const modules = service(ctx, 'clientModules')
      if (modules && typeof modules.clientPath === 'function') clientModule = modules.clientPath(name) ? 'registered' : 'missing'
    } catch {
      clientModule = 'unknown'
    }
    return {
      host: {
        routes: [...servedRoutes],
        tool: toolRegistered,
        clientModule,
        problems: toolRegistered ? [] : ['tool-not-registered']
      },
      client: clientReports.snapshot()
    }
  }

  // The agent reads the same snapshot and runs the same repairs as the page.
  ctx.inject(['tools'], (inner) => {
    if (!ownsRoutes(ctx.fiber?.entry?.options?.id, ROW_ID)) return
    if (typeof inner.tools?.register !== 'function') {
      // DSH 0.2.3 moves the tool registries. A missing hook must not look like
      // a healthy plugin: say it once and let the selfcheck carry the problem.
      if (!toolWarningLogged) {
        toolWarningLogged = true
        ctx.logger?.warn?.('[unthrottle] tool-not-registered: this host exposes no tools.register, so unthrottle_status is unavailable')
      }
      return
    }
    inner.effect(() => {
      const dispose = inner.tools.register(statusTool({ build: buildStatusNow, actions, selfcheck }))
      toolRegistered = true
      toolWarningLogged = false
      return () => {
        toolRegistered = false
        if (typeof dispose === 'function') dispose()
      }
    })
  })
  ctx.inject(['connection'], (inner) => {
    if (!ownsRoutes(ctx.fiber?.entry?.options?.id, ROW_ID)) return
    if (typeof inner.connection?.fetch?.register !== 'function') return
    for (const route of cockpitRoutes({
      build: buildStatusNow,
      actions,
      reports: clientReports,
      provider: providerActions({
        descriptors: () => hubRegistry.descriptors,
        hub: () => hub,
        credentials: ctx.credentials,
        toRef: credentialRef,
        keySource: (env) => keys.describe(env),
        resolveKey: async (env) => (await keys.resolve(env))?.value,
        accountsOf: (provider) => store.accountsOf(provider),
        switchAccount: async (provider, slot) => {
          const switched = await store.switchAccount(provider, slot)
          // The plan windows belong to the account that answered last.
          if (switched) usage.forget(provider)
          return switched
        },
        setOptIn: (id, on) => editOwnConfig(ctx, (current) => {
          const hubConfig = current?.hub && typeof current.hub === 'object' ? current.hub : {}
          const list = Array.isArray(hubConfig.optIn) ? hubConfig.optIn.filter(entry => typeof entry === 'string') : []
          const next = on ? [...new Set([...list, id])] : list.filter(entry => entry !== id)
          return { ...current, hub: { ...hubConfig, optIn: next } }
        }),
        sync: () => syncHub({ report: false })
      }),
      log: (message) => inner.logger?.warn?.(`[unthrottle] cockpit ${message}`)
    }).concat([turnsRoute({ ledger: turnLedger }), signInRoute({ signIn })])) {
      inner.effect(() => {
        try {
          const dispose = inner.connection.fetch.register(route)
          servedRoutes.push(route.path)
          return () => {
            const at = servedRoutes.indexOf(route.path)
            if (at !== -1) servedRoutes.splice(at, 1)
            if (typeof dispose === 'function') dispose()
          }
        } catch {
          return () => {}
        }
      })
    }
  })
}

/**
 * Which provider a turn counts against: a pool turn counts on the member that
 * served it, and each failover attempt counts as a failure of its own member.
 * @param {any} turn
 */
export function turnSignals(turn) {
  const provider = typeof turn?.provider === 'string' ? turn.provider : ''
  if (provider !== POOL_PROVIDER) return { provider, failed: [] }
  const served = typeof turn?.servedBy === 'string' ? turn.servedBy.split('/')[0] : ''
  const failed = Array.isArray(turn?.failovers)
    ? turn.failovers.map(entry => (typeof entry?.from === 'string' ? entry.from.split('/')[0] : '')).filter(Boolean)
    : []
  return { provider: served, failed }
}

export { PROVIDERS }
