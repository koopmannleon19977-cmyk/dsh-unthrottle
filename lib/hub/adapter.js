/**
 * Hub adapter: exposes registry descriptors as ordinary harness LLM routes.
 *
 * A route is BYOK (key from the harness credential store or the environment),
 * keyless (a loopback server such as Ollama) or an OAuth preset backed by
 * a grant. Presets with `transport: subscription` reuse the verified provider
 * modules in `lib/providers/*`, which carry the vendor-specific OAuth context
 * (Claude Code identity, ChatGPT-plan preview rules, Cloud Code Assist); the
 * generic protocol modules serve BYOK and preset transports alike otherwise.
 */

import { harnessCode, hydrateAttachmentImages, imageTargetFor, llmError, resolveCacheTtl, retryPolicyFor } from '../adapter.js'
import { resolvedModelInfo } from '../catalog.js'
import { ProviderError, code, sanitizeSecrets } from '../errors.js'
import { createKeySource } from './keys.js'
import { presetEnabled } from './policy.js'
import {
  CooldownBook, FIRST_CHUNK_TIMEOUT_MS, POOL_DISPLAY_NAME, POOL_PROVIDER, StickyBook, mapEffort, mergeModelInfo,
  planAwareOrder, runPool, NEARLY_SPENT_AT
} from './pool.js'
import { protocols } from './protocols/index.js'
import * as anthropicProvider from '../providers/anthropic.js'
import * as antigravityProvider from '../providers/antigravity.js'
import * as openaiProvider from '../providers/openai.js'
import * as xaiProvider from '../providers/xai.js'

const CATALOG_TTL_MS = 5 * 60 * 1000
const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384
const RETRYABLE_CODES = Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
const LOCAL_PROBE_TIMEOUT_MS = 1500

/** Verified subscription implementations used by `preset.transport: subscription`. */
export const SUBSCRIPTION_HANDLERS = Object.freeze({
  anthropic: anthropicProvider,
  xai: xaiProvider,
  openai: openaiProvider,
  antigravity: antigravityProvider
})

/**
 * Pick the descriptors that become routes.
 *
 * - an id reserved by a legacy subscription route, outside the allowlist or
 *   already owned by another harness adapter is skipped;
 * - a `native` descriptor (its id is a built-in harness route) needs
 *   `hub.optIn`;
 * - a keyless loopback descriptor needs a reachable server;
 * - a keyed descriptor needs its key, and a key-based plan whose policy is not
 *   `standard` needs `hub.optIn`;
 * - otherwise a policy-enabled OAuth preset needs its grant.
 *
 * `keyed` lists descriptor ids whose key resolved; without it the process
 * environment is read synchronously, which keeps simple callers simple.
 *
 * @param {{ descriptors: readonly any[], env?: Record<string, string|undefined>,
 *   reserved?: readonly string[], allow?: readonly string[], grants?: readonly string[],
 *   config?: any, usePresets?: boolean, keyed?: Iterable<string>, reachable?: Iterable<string>,
 *   optIn?: readonly string[], foreign?: Iterable<string> }} input
 * @returns {{ selected: any[], missingKey: string[], missingGrant: string[], needsOptIn: string[],
 *   offline: string[], skipped: Array<{ id: string, reason: string }> }}
 */
export function hubProviderRoutes(input) {
  const env = input.env || process.env
  const reserved = new Set(input.reserved || [])
  const allow = new Set(input.allow || [])
  const grants = new Set(input.grants || [])
  const keyed = input.keyed ? new Set(input.keyed) : undefined
  const reachable = new Set(input.reachable || [])
  const optIn = new Set(input.optIn || [])
  const foreign = new Set(input.foreign || [])
  const config = input.config || {}
  const usePresets = input.usePresets === true
  /** @type {any[]} */
  const selected = []
  /** @type {string[]} */
  const missingKey = []
  /** @type {string[]} */
  const missingGrant = []
  /** @type {string[]} */
  const needsOptIn = []
  /** @type {string[]} */
  const offline = []
  /** @type {Array<{ id: string, reason: string }>} */
  const skipped = []
  for (const descriptor of input.descriptors || []) {
    if (!descriptor || reserved.has(descriptor.id)) continue
    if (allow.size > 0 && !allow.has(descriptor.id)) continue
    if (!protocols[descriptor.protocol]) continue
    if (foreign.has(descriptor.id)) {
      skipped.push({ id: descriptor.id, reason: 'route id is owned by another adapter' })
      continue
    }
    if (descriptor.native && !optIn.has(descriptor.id)) {
      skipped.push({ id: descriptor.id, reason: 'the harness ships this route itself; list it in hub.optIn to use the hub route instead' })
      continue
    }
    if (descriptor.auth?.type === 'none') {
      if (reachable.has(descriptor.id)) selected.push(descriptor)
      else offline.push(descriptor.id)
      continue
    }
    const envName = descriptor.auth?.env
    const hasKey = envName
      ? (keyed ? keyed.has(descriptor.id) : Boolean(env[envName] && String(env[envName]).trim()))
      : false
    if (hasKey) {
      const policy = descriptor.policy || 'standard'
      if (policy !== 'standard' && !optIn.has(descriptor.id)) {
        needsOptIn.push(descriptor.id)
        continue
      }
      selected.push(descriptor)
      continue
    }
    if (usePresets && descriptor.preset && presetEnabled(descriptor, config)) {
      if (grants.has(descriptor.preset.provider)) selected.push(descriptor)
      else missingGrant.push(descriptor.id)
      continue
    }
    if (!descriptor.preset && envName) missingKey.push(descriptor.id)
  }
  return { selected, missingKey, missingGrant, needsOptIn, offline, skipped }
}

/**
 * Whether a keyless loopback endpoint answers. Any HTTP answer below 500 means
 * a server is listening; a refused connection or a timeout means it is not.
 *
 * @param {any} descriptor
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function probeLocal(descriptor, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const timeoutMs = options.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS
  try {
    const response = await fetchImpl(`${descriptor.baseUrl}/models`, {
      method: 'GET',
      headers: { accept: 'application/json', ...(descriptor.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs)
    })
    try {
      await response.body?.cancel?.()
    } catch {
      // The status is all the probe needs.
    }
    return response.status < 500
  } catch {
    return false
  }
}

/**
 * A rate limit that only lifts after this long is an exhausted plan window, not a
 * burst: report it as QUOTA so the harness shows its quota notice instead of
 * retrying for hours.
 */
export const QUOTA_WAIT_MS = 10 * 60 * 1000

/** @param {string} harnessCode @param {number|undefined} waitMs */
export function quotaCode(harnessCode, waitMs) {
  return harnessCode === 'RATE_LIMIT' && Number.isFinite(waitMs) && /** @type {number} */ (waitMs) >= QUOTA_WAIT_MS ? 'QUOTA' : harnessCode
}

/**
 * Passes every chunk through and hands the last usage report to a listener.
 * @param {AsyncIterable<any>} source
 * @param {(usage: any) => void} onUsage
 */
async function* tapUsage(source, onUsage) {
  for await (const chunk of source) {
    if (chunk && chunk.type === 'usage' && chunk.usage) onUsage(chunk.usage)
    yield chunk
  }
}

/**
 * @param {any} error
 * @param {typeof Error} LlmError
 */
function rethrowLlm(error, LlmError) {
  if (error instanceof LlmError) throw error
  if (error && typeof error === 'object' && error.name === 'AbortError') throw error
  if (error instanceof ProviderError) {
    if (error.code === code.ABORTED && error.cause && typeof error.cause === 'object' && error.cause.name === 'AbortError') {
      throw error.cause
    }
    /** @type {Record<string, any>} */
    const opts = {}
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) opts.status = error.status
    if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) opts.providerRetryAfterMs = error.retryAfterMs
    if (typeof error.requestId === 'string' && error.requestId.length > 0) opts.requestId = error.requestId
    if (error.cause !== undefined) opts.cause = error.cause
    const message = error.body ? `${error.message}: ${error.body}` : error.message
    throw llmError(LlmError, message, quotaCode({
      NO_CREDENTIAL: 'AUTH',
      AUTH: 'AUTH',
      RATE_LIMIT: 'RATE_LIMIT',
      QUOTA: 'QUOTA',
      SERVER: 'SERVER',
      TIMEOUT: 'TIMEOUT',
      TRANSPORT: 'TRANSPORT',
      EMPTY_RESPONSE: 'EMPTY_RESPONSE',
      PROTOCOL: 'MALFORMED_RESPONSE',
      UNSUPPORTED: 'MALFORMED_RESPONSE',
      ABORTED: 'ABORTED'
    }[error.code] || 'TRANSPORT', opts.providerRetryAfterMs), opts)
  }
  const message = sanitizeSecrets(error instanceof Error ? error.message : String(error), 300)
  throw llmError(LlmError, message || 'LLM adapter failed', harnessCode(error))
}

/**
 * @param {any} descriptor
 * @param {string} modelId
 */
function declaredModel(descriptor, modelId) {
  return (descriptor.models || []).find(model => model.id === modelId)
}

/**
 * @param {{ LlmAdapter: any, LlmError: any,
 *   resolveAttachments?: () => { readImageRequest?: Function } | undefined,
 *   handlers?: Record<string, any>,
 *   projectImages?: (messages: readonly any[]) => any[] }} base
 */
export function createHubAdapterClass({ LlmAdapter, LlmError, resolveAttachments, handlers, projectImages }) {
  const subscriptionHandlers = handlers || SUBSCRIPTION_HANDLERS

  class HubAdapter extends LlmAdapter {
    /**
     * @param {readonly any[]} descriptors
     * @param {{ env?: Record<string, string|undefined>, keys?: import('./keys.js').KeySource,
     *   fetchImpl?: typeof fetch,
     *   catalogTtlMs?: number, now?: () => number,
     *   store?: { fresh(provider: string, options?: any): Promise<{ access: string }>, block?: Function },
     *   tokenSource?: (provider: string, options?: any) => Promise<string | { access: string, subject?: string } | undefined>,
     *   claudeThinkingDisplay?: 'summarized'|'omitted', claudeCacheTtl?: 'auto'|'5m'|'1h',
     *   onRateLimit?: (provider: string, headers: Record<string, string>) => void,
     *   pools?: readonly import('./pool.js').Pool[],
     *   runtime?: { listProviders?: () => Array<{ id: string }>, prepareCall?: Function, stream?: Function, imageRequestTarget?: Function },
     *   onPoolEvent?: (pool: string, event: any) => void,
     *   onTurn?: (turn: any) => void,
   *   planUtilization?: (provider: string) => number|undefined,
   *   signals?: { forecastMinutes?: (provider: string) => number|undefined,
   *     latencyP95?: (provider: string) => number|undefined,
   *     failureRate?: (provider: string) => number|undefined,
   *     costPerMTok?: (provider: string) => number|undefined },
   *   routing?: 'balanced'|'fastest'|'cheapest'|'quota',
   *   decisions?: import('./pool.js').RoutingLedger,
   *   firstChunkTimeoutMs?: number,
   *   onUsage?: (provider: string, model: string, usage: any, extra: { cacheTtl?: '5m'|'1h' }) => void }} [options]
     */
    constructor(descriptors, options = {}) {
      super()
      /** @type {Map<string, any>} */
      this.descriptors = new Map((descriptors || []).map(descriptor => [descriptor.id, descriptor]))
      this.env = options.env || process.env
      this.keys = options.keys || createKeySource({ env: this.env })
      this.fetchImpl = options.fetchImpl || fetch
      // The edition travels with the adapter so a preset branch cannot outlive its gate.
      this.edition = options.edition
      this.config = options.config
      this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS
      this.now = options.now || Date.now
      this.store = options.store
      this.claudeThinkingDisplay = options.claudeThinkingDisplay
      this.claudeCacheTtl = options.claudeCacheTtl
      this.onRateLimit = options.onRateLimit
      this.tokenSource = typeof options.tokenSource === 'function'
        ? options.tokenSource
        : options.store && typeof options.store.fresh === 'function'
          // Hand over the whole grant: the adapter needs the account id beside
          // the access token for the thinking-prefix binding.
          ? async (provider, request) => options.store.fresh(provider, request)
          : undefined
      /** @type {Map<string, { at: number, raw: any[], infos: any[] }>} */
      this.catalogCache = new Map()
      /** @type {Map<string, import('./pool.js').Pool>} */
      this.pools = new Map((options.pools || []).map(pool => [pool.id, pool]))
      this.runtime = options.runtime
      this.onPoolEvent = options.onPoolEvent
      this.onTurn = options.onTurn
      this.planUtilization = options.planUtilization
      this.signals = options.signals
      this.routing = options.routing
      this.decisions = options.decisions
      this.onUsage = options.onUsage
      this.firstChunkTimeoutMs = options.firstChunkTimeoutMs ?? FIRST_CHUNK_TIMEOUT_MS
      this.cooldowns = new CooldownBook({ now: this.now })
      this.sticky = new StickyBook({ now: this.now })
      /** Hub route ids currently registered; pool members on them are called directly. */
      /** @type {Set<string>} */
      this.activeRoutes = new Set()
      /** Route ids this adapter's registration holds; never foreign. */
      /** @type {Set<string>} */
      this.ownedRoutes = new Set()
    }

    /**
     * The hub route ids currently registered with the harness.
     * @param {Iterable<string>} ids
     */
    setActiveRoutes(ids) {
      this.activeRoutes = new Set(ids)
    }

    /** @param {readonly any[]} pools */
    setPools(pools) {
      this.pools = new Map((pools || []).map(pool => [pool.id, pool]))
    }

    /** @param {string} model */
    poolFor(model) {
      const pool = this.pools.get(model)
      if (!pool) throw new ProviderError(`unknown pool ${model}; configured: ${[...this.pools.keys()].join(', ') || '(none)'}`, code.UNSUPPORTED)
      return pool
    }

    /** Route ids another adapter serves, as the harness lists them. */
    foreignRoutes() {
      try {
        const listed = this.runtime?.listProviders?.() || []
        return new Set(listed.map(entry => entry?.id).filter(id => typeof id === 'string' && id !== POOL_PROVIDER && !this.activeRoutes.has(id) && !this.ownedRoutes.has(id)))
      } catch {
        return new Set()
      }
    }

    /**
     * `hub` when this adapter serves the member's route, `foreign` when another
     * harness adapter does, undefined while nobody serves it.
     * @param {{ provider: string }} member
     * @param {Set<string>} [foreign]
     */
    memberRoute(member, foreign = this.foreignRoutes()) {
      if (member.provider === POOL_PROVIDER) return undefined
      if (this.activeRoutes.has(member.provider)) return 'hub'
      if (foreign.has(member.provider) && typeof this.runtime?.stream === 'function') return 'foreign'
      return undefined
    }

    /** @param {import('./pool.js').Pool} pool */
    availableMembers(pool) {
      const foreign = this.foreignRoutes()
      return pool.members.filter(member => this.memberRoute(member, foreign) !== undefined)
    }

    /** Whether any configured pool has a member that can serve it right now. */
    poolsAvailable() {
      for (const pool of this.pools.values()) if (this.availableMembers(pool).length > 0) return true
      return false
    }

    /**
     * Metadata for one member, or undefined when it cannot be described.
     * @param {import('./pool.js').PoolMember} member
     * @param {AbortSignal} [signal]
     */
    async memberInfo(member, signal) {
      const route = this.memberRoute(member)
      try {
        if (route === 'hub') return await this.resolveModel(member.provider, member.model, signal)
        if (route === 'foreign' && typeof this.runtime?.prepareCall === 'function') {
          const prepared = await this.runtime.prepareCall({ provider: member.provider, model: member.model }, signal)
          return {
            provider: member.provider,
            id: member.model,
            name: member.model,
            ...(prepared?.inputModalities ? { inputModalities: [...prepared.inputModalities] } : {}),
            ...(Number.isFinite(prepared?.context?.contextWindow) ? { context: { contextWindow: prepared.context.contextWindow } } : {}),
            ...(Number.isFinite(prepared?.config?.maxTokens) ? { defaultMaxTokens: prepared.config.maxTokens } : {}),
            ...(prepared?.systemPromptUpdate ? { systemPromptUpdate: prepared.systemPromptUpdate } : {})
          }
        }
      } catch {
        return undefined
      }
      return undefined
    }

    /**
     * @param {import('./pool.js').PoolMember} member
     * @param {any} options the pool call's options
     */
    async *streamPoolMember(member, options) {
      const route = this.memberRoute(member)
      if (!route) {
        throw llmError(LlmError, `${member.provider} is not registered`, 'NO_ADAPTER')
      }
      const info = await this.memberInfo(member, options.signal)
      const limit = Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : undefined
      const maxTokens = Number.isFinite(options.maxTokens) && limit ? Math.min(options.maxTokens, limit) : options.maxTokens
      if (route === 'foreign') {
        const { reasoningEffort: _effort, ...rest } = options
        yield* this.runtime.stream({ ...rest, provider: member.provider, model: member.model, ...(maxTokens !== undefined ? { maxTokens } : {}) })
        return
      }
      const efforts = info?.reasoning?.efforts?.map(effort => effort.id)
      const reasoningEffort = mapEffort(options.reasoningEffort, efforts)
      let messages = options.messages
      if (info?.inputModalities && !info.inputModalities.includes('image') && typeof projectImages === 'function') {
        messages = projectImages(messages)
      }
      // The inner route: the pool call reports one turn for the whole chain.
      yield* this.streamRoute({
        ...options,
        provider: member.provider,
        model: member.model,
        messages,
        reasoningEffort,
        ...(maxTokens !== undefined ? { maxTokens } : {})
      })
    }

    /**
     * One error for a pool call that no member could serve, carrying the
     * shortest wait so the harness retry does not hammer cooling members.
     * @param {import('./pool.js').Pool} pool
     * @param {import('./pool.js').PoolFailure} failure
     * @param {Array<{ member: any, failure: any, cooldownMs: number }>} attempts
     */
    poolError(pool, failure, attempts) {
      const tried = attempts.map(({ member, failure: reason, cooldownMs }) =>
        `${member.key} ${reason.code}${reason.status ? ` ${reason.status}` : ''}${cooldownMs ? ` (cooling ${Math.round(cooldownMs / 1000)} s)` : ''}`)
      const waits = pool.members.map(member => this.cooldowns.remaining(member)).filter(ms => ms > 0)
      const message = `pool ${pool.id}: no member could serve the request${tried.length ? `; tried ${tried.join(', ')}` : ''}: ${sanitizeSecrets(failure.message || '', 200)}`
      const wait = waits.length ? Math.min(...waits) : failure.retryAfterMs
      return llmError(LlmError, message, quotaCode(failure.code || 'TRANSPORT', wait), {
        ...(failure.status ? { status: failure.status } : {}),
        ...(wait ? { providerRetryAfterMs: wait } : {})
      })
    }

    /**
     * @param {any} options
     * @param {(event: any) => void} [sink] per-call listener, beside the shared onPoolEvent
     */
    async *streamPool(options, sink) {
      const pool = this.poolFor(options.model)
      const members = typeof this.planUtilization === 'function'
        ? planAwareOrder(this.availableMembers(pool), (provider) => this.planUtilization(provider), { background: typeof options.purpose === 'string' })
        : this.availableMembers(pool)
      const sessionId = options.sessionId || options.session_id || options.conversationId
      yield* runPool({
        pool,
        members,
        book: this.cooldowns,
        ...(this.signals !== undefined ? { signals: this.signals } : {}),
        ...(this.routing !== undefined ? { routing: this.routing } : {}),
        ...(this.decisions !== undefined ? { decisions: this.decisions } : {}),
        ...(typeof this.planUtilization === 'function' ? { utilizationOf: (provider) => this.planUtilization(provider) } : {}),
        signal: options.signal,
        ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
        ...(typeof options.purpose === 'string' ? { purpose: options.purpose } : {}),
        sticky: this.sticky,
        // Routes of other adapters (the harness's own DeepSeek route) bill per
        // token; a session that fell back there returns to the plans next turn.
        stickable: (member) => this.memberRoute(member) !== 'foreign',
        ...(typeof this.planUtilization === 'function'
          ? { isSpent: (key) => {
              const member = pool.members.find(entry => entry.key === key)
              const used = member ? this.planUtilization(member.provider) : undefined
              return typeof used === 'number' && used >= NEARLY_SPENT_AT
            } }
          : {}),
        firstChunkTimeoutMs: this.firstChunkTimeoutMs,
        stream: (member, signal) => this.streamPoolMember(member, { ...options, signal }),
        toError: (failure, attempts) => this.poolError(pool, failure, attempts),
        onEvent: (event) => {
          sink?.(event)
          this.onPoolEvent?.(pool.id, event)
        }
      })
    }

    /**
     * The last routing decision of one pool, or undefined when none ran yet.
     * @param {string} poolId
     */
    poolDecision(poolId) {
      return this.decisions?.poolDecision?.(poolId)
    }

    /** @param {string} provider */
    descriptorFor(provider) {
      const descriptor = this.descriptors.get(provider)
      if (!descriptor) throw new ProviderError(`unknown hub provider ${provider}`, code.UNSUPPORTED)
      return descriptor
    }

    /** @param {any} descriptor */
    subscriptionHandler(descriptor) {
      if (descriptor?.preset?.transport !== 'subscription') return undefined
      const handler = subscriptionHandlers[descriptor.preset.provider]
      if (!handler) {
        throw new ProviderError(
          `no subscription transport for preset provider ${descriptor.preset.provider}`,
          code.UNSUPPORTED
        )
      }
      return handler
    }

    /**
     * BYOK wins when its key is set; otherwise the descriptor's OAuth preset
     * uses the stored grant. Presets that use the subscription transport do not
     * need a BYOK header at all.
     *
     * @param {any} descriptor
     * @param {{ force?: boolean, rejectedAccess?: string }} [request]
     * @returns {Promise<{ descriptor: any, access: string, mode: 'api-key'|'oauth'|'none' }>}
     */
    async authFor(descriptor, request = {}) {
      if (descriptor.auth?.type === 'none') {
        return { descriptor, access: '', mode: 'none' }
      }
      const envName = descriptor.auth?.env
      const resolved = envName ? await this.keys.resolve(envName) : undefined
      if (resolved?.value) {
        return { descriptor, access: resolved.value, mode: 'api-key' }
      }
      // A preset whose gate is closed must never lend a stored grant.
      if (descriptor.preset && typeof this.tokenSource === 'function' && presetEnabled(descriptor, this.config || {})) {
        let token
        try {
          token = await this.tokenSource(descriptor.preset.provider, request)
        } catch (error) {
          throw new ProviderError(
            `${descriptor.id}: no usable ${descriptor.preset.provider} grant (${sanitizeSecrets(error instanceof Error ? error.message : String(error), 200)})`,
            code.AUTH,
            { cause: error }
          )
        }
        // A token source may hand over the grant (account id included) or only
        // the access string; both are accepted.
        const access = typeof token === 'string'
          ? token
          : token && typeof token === 'object'
            ? token.access
            : undefined
        const subject = token && typeof token === 'object' && typeof token.subject === 'string' && token.subject.trim()
          ? token.subject.trim()
          : undefined
        if (access && String(access).trim()) {
          return {
            descriptor: descriptor.auth
              ? { ...descriptor, auth: { ...descriptor.auth, header: 'authorization', scheme: 'Bearer' } }
              : descriptor,
            access: String(access).trim(),
            mode: 'oauth',
            ...(subject ? { subject } : {})
          }
        }
      }
      const base = descriptor.auth
        ? `${descriptor.id} has no API key; set ${descriptor.auth.env} with "node bin/providers.mjs key set ${descriptor.id}" or in the environment`
        : `${descriptor.id} has no OAuth credential`
      const hint = descriptor.preset
        ? ` and no ${descriptor.preset.provider} grant; run "node bin/login.mjs login ${descriptor.preset.provider}"`
        : ''
      throw new ProviderError(`${base}${hint}`, code.NO_CREDENTIAL)
    }

    /** @param {string} provider */
    providerInfo(provider) {
      if (provider === POOL_PROVIDER) return { id: provider, name: POOL_DISPLAY_NAME }
      const descriptor = this.descriptors.get(provider)
      if (!descriptor) return { id: provider, name: provider }
      const handler = descriptor.preset?.transport === 'subscription'
        ? subscriptionHandlers[descriptor.preset.provider]
        : undefined
      return { id: provider, name: handler?.displayName || descriptor.name }
    }

    /** @param {string} provider */
    providerRetryPolicy(provider) {
      if (provider === POOL_PROVIDER) {
        // The pool already moved through its members; a harness retry only
        // repeats the walk, so it stays short.
        return Object.freeze({ ...retryPolicyFor(provider), maxRetries: 2, retryableCodes: RETRYABLE_CODES })
      }
      const descriptor = this.descriptors.get(provider)
      const base = descriptor?.preset?.transport === 'subscription' ? descriptor.preset.provider : provider
      return Object.freeze({ ...retryPolicyFor(base), retryableCodes: RETRYABLE_CODES })
    }

    /**
     * @param {string} provider
     * @param {string} model
     * @param {{ width: number, height: number, bytes: number }} image
     */
    imageRequestTarget(provider, model, image) {
      if (provider === POOL_PROVIDER) {
        const pool = this.pools.get(model)
        const member = pool ? this.availableMembers(pool)[0] : undefined
        if (member && this.memberRoute(member) === 'hub') return this.imageRequestTarget(member.provider, member.model, image)
        if (member && typeof this.runtime?.imageRequestTarget === 'function') {
          try {
            return this.runtime.imageRequestTarget(member.provider, member.model, image)
          } catch {
            // Fall back to the conservative default below.
          }
        }
        return imageTargetFor(provider, model, image)
      }
      const descriptor = this.descriptors.get(provider)
      return imageTargetFor(descriptor?.preset?.provider || provider, model, image)
    }

    /**
     * List the models a candidate API key unlocks, without storing the key or
     * touching the catalog cache. The cockpit runs this before it saves a key.
     * @param {string} provider
     * @param {string} key
     * @param {AbortSignal} [signal]
     * @returns {Promise<{ ids: string[], live: boolean }>} model ids, and whether the provider itself answered
     */
    async checkKey(provider, key, signal) {
      const descriptor = this.descriptorFor(provider)
      if (descriptor.auth?.type !== 'api-key') throw new ProviderError(`${provider} does not take an API key`, code.UNSUPPORTED)
      const protocol = protocols[descriptor.protocol]
      const result = await protocol.listModels({ descriptor, apiKey: key, fetchImpl: this.fetchImpl, signal })
      return { ids: (result.models || []).map(model => model.id), live: result.source !== 'static' }
    }

    /**
     * The live catalog, read again instead of from the cache.
     * @param {string} provider
     * @param {AbortSignal} [signal]
     */
    async refreshModels(provider, signal) {
      this.catalogCache.delete(provider)
      return this.listModels(provider, signal)
    }

    /**
     * @param {string} provider
     * @param {AbortSignal} [signal]
     */
    async listModels(provider, signal) {
      if (provider === POOL_PROVIDER) {
        signal?.throwIfAborted?.()
        /** @type {any[]} */
        const infos = []
        for (const pool of this.pools.values()) {
          const available = this.availableMembers(pool)
          if (available.length === 0) continue
          const missing = pool.members.length - available.length
          infos.push({
            provider,
            id: pool.id,
            name: pool.name,
            description: `Failover: ${available.map(member => member.key).join(' -> ')}${missing ? ` (${missing} member${missing === 1 ? '' : 's'} without a route)` : ''}`,
            inputModalities: ['text', 'image']
          })
        }
        return infos
      }
      let descriptor
      try {
        descriptor = this.descriptorFor(provider)
      } catch (error) {
        rethrowLlm(error, LlmError)
      }
      signal?.throwIfAborted?.()
      const cached = this.catalogCache.get(provider)
      if (cached && this.now() - cached.at < this.catalogTtlMs) return cached.infos
      try {
        const auth = await this.authFor(descriptor)
        const handler = auth.mode === 'oauth' ? this.subscriptionHandler(descriptor) : undefined
        /** @type {any[]} */
        let raw
        if (handler) {
          raw = await handler.listModels(auth.access, this.fetchImpl, { signal, ...(this.edition ? { edition: this.edition } : {}) })
        } else {
          const protocol = protocols[descriptor.protocol]
          const result = await protocol.listModels({
            descriptor: auth.descriptor,
            apiKey: auth.access,
            fetchImpl: this.fetchImpl,
            signal
          })
          raw = result.models
        }
        const infos = raw.map(model => {
          const declared = declaredModel(descriptor, model.id)
          const name = model.name || declared?.name || model.id
          const description = model.description || declared?.description
          return {
            provider,
            id: model.id,
            name,
            ...(description ? { description } : {}),
            inputModalities: declared?.input || ['text', 'image']
          }
        })
        this.catalogCache.set(provider, { at: this.now(), raw, infos })
        return infos
      } catch (error) {
        if (cached && !signal?.aborted) return cached.infos
        rethrowLlm(error, LlmError)
      }
    }

    /**
     * @param {string} provider
     * @param {string} model
     * @param {AbortSignal} [signal]
     */
    async resolveModel(provider, model, signal) {
      if (provider === POOL_PROVIDER) {
        try {
          const pool = this.poolFor(model)
          const available = this.availableMembers(pool)
          const infos = []
          for (const member of available) infos.push(await this.memberInfo(member, signal))
          return mergeModelInfo({ ...pool, members: available.length ? available : pool.members }, infos)
        } catch (error) {
          rethrowLlm(error, LlmError)
        }
      }
      try {
        const descriptor = this.descriptorFor(provider)
        signal?.throwIfAborted?.()
        const cached = this.catalogCache.get(provider)
        const live = cached?.raw?.find(entry => entry.id === model)
        const handler = descriptor.preset?.transport === 'subscription'
          ? subscriptionHandlers[descriptor.preset.provider]
          : undefined
        if (handler) {
          return { ...resolvedModelInfo(descriptor.preset.provider, model, live?.name, live || {}), provider }
        }
        const declared = declaredModel(descriptor, model)
        const contextWindow = live?.contextWindow || declared?.contextWindow || DEFAULT_CONTEXT_WINDOW
        const maxOutputTokens = live?.maxOutputTokens || declared?.maxOutputTokens || DEFAULT_MAX_OUTPUT_TOKENS
        const efforts = declared?.reasoning
        return {
          provider,
          id: model,
          name: live?.name || declared?.name || model,
          inputModalities: declared?.input || ['text', 'image'],
          context: { contextWindow },
          defaultMaxTokens: maxOutputTokens,
          ...(efforts && efforts.length
            ? {
                reasoning: {
                  efforts: efforts.map(effort => ({ id: effort, name: effort })),
                  defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0]
                }
              }
            : {})
        }
      } catch (error) {
        rethrowLlm(error, LlmError)
      }
    }

    /**
     * @param {string} provider
     * @param {ProviderError} error
     */
    async recordBlock(provider, error) {
      if (!(error instanceof ProviderError) || !error.blockReason) return
      try {
        await this.store?.block?.(provider, { reason: error.blockReason })
      } catch {
        // The request already failed with the provider's own explanation.
      }
    }

    /**
     * @param {any} descriptor
     * @param {{ access: string }} auth
     * @param {any} options
     * @param {readonly any[]} messages
     */
    subscriptionRequest(descriptor, auth, options, messages, edition) {
      const provider = descriptor.preset.provider
      const sessionId = options.sessionId || options.session_id || options.conversationId
      return {
        ...(edition ? { edition } : {}),
        access: auth.access,
        ...(auth.subject ? { accountId: auth.subject } : {}),
        model: options.model,
        system: options.system,
        messages,
        tools: options.tools,
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        stop: options.stop,
        reasoningEffort: options.reasoningEffort,
        signal: options.signal,
        fetchImpl: this.fetchImpl,
        ...(sessionId ? { sessionId } : {}),
        ...(options.purpose ? { purpose: options.purpose } : {}),
        ...(provider === 'anthropic' ? {
          ...(this.claudeThinkingDisplay ? { thinkingDisplay: this.claudeThinkingDisplay } : {}),
          ...(this.claudeCacheTtl ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {})
        } : {}),
        ...(this.onRateLimit ? { onRateLimit: (headers) => this.onRateLimit(provider, headers) } : {})
      }
    }

    /**
     * @param {any} descriptor
     * @param {{ access: string, descriptor: any }} auth
     * @param {any} options
     * @param {readonly any[]} messages
     */
    async *streamSubscription(descriptor, auth, options, messages) {
      const provider = descriptor.preset.provider
      const handler = this.subscriptionHandler(descriptor)
      let current = auth
      let rejectedAccess
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) {
          try {
            current = await this.authFor(descriptor, { force: true, rejectedAccess })
          } catch (error) {
            rethrowLlm(error, LlmError)
          }
        }
        let yielded = false
        try {
          for await (const chunk of handler.stream(this.subscriptionRequest(descriptor, current, options, messages, this.edition))) {
            yielded = true
            yield chunk
          }
          return
        } catch (error) {
          if (
            attempt === 0
            && !yielded
            && !options.signal?.aborted
            && error instanceof ProviderError
            && error.status === 401
            && typeof this.tokenSource === 'function'
          ) {
            rejectedAccess = current.access
            continue
          }
          await this.recordBlock(provider, error)
          rethrowLlm(error, LlmError)
        }
      }
    }

    /**
     * One model call. Reports a turn record through onTurn when it ends:
     * session, route, the member that served and any failovers on the way.
     * Ids and timestamps only, never prompt or answer text.
     * @param {any} options
     */
    async *stream(options) {
      const startedAt = this.now()
      /** @type {{ from: string, code?: string }[]} */
      const failovers = []
      /** @type {string|undefined} */
      let servedBy = options.provider === POOL_PROVIDER ? undefined : `${options.provider}/${options.model}`
      let ok = false
      /** @type {number|undefined} */
      let firstChunkAt
      /** @type {any} */
      let usage
      try {
        const source = options.provider === POOL_PROVIDER
          ? tapUsage(this.streamPool(options, (event) => {
              if (event.type === 'served') servedBy = event.member.key
              else if (event.type === 'failover') failovers.push({ from: event.member.key, ...(event.failure?.code ? { code: event.failure.code } : {}) })
            }), (value) => { usage = value })
          : tapUsage(this.streamRoute(options), (value) => { usage = value })
        try {
          for await (const chunk of source) {
            if (firstChunkAt === undefined) firstChunkAt = this.now()
            yield chunk
          }
        } catch (error) {
          if (options.provider === POOL_PROVIDER) rethrowLlm(error, LlmError)
          throw error
        }
        ok = true
      } finally {
        if (!ok && options.provider !== POOL_PROVIDER) servedBy = undefined
        const sessionId = options.sessionId || options.session_id || options.conversationId
        try {
          this.onTurn?.({
            ...(typeof sessionId === 'string' ? { sessionId } : {}),
            ...(typeof options.purpose === 'string' ? { purpose: options.purpose } : {}),
            provider: options.provider,
            model: options.model,
            ...(servedBy ? { servedBy } : {}),
            failovers,
            ok,
            startedAt,
            ...(firstChunkAt !== undefined ? { ttftMs: Math.max(0, firstChunkAt - startedAt) } : {}),
            endedAt: this.now()
          })
        } catch {
          // a ledger problem never touches the conversation
        }
        const slash = servedBy ? servedBy.indexOf('/') : -1
        const provider = slash > 0 ? servedBy.slice(0, slash) : ''
        // A member on a foreign route was served (and counted) by its own adapter.
        const foreign = Boolean(provider) && this.memberRoute({ provider }) === 'foreign'
        if (usage && servedBy && !foreign) {
          try {
            this.onUsage?.(provider, servedBy.slice(slash + 1), usage, {
              ...(provider === 'anthropic' ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {})
            })
          } catch {
            // statistics only
          }
        }
      }
    }

    /** @param {any} options */
    async *streamRoute(options) {
      try {
        const descriptor = this.descriptorFor(options.provider)
        const auth = await this.authFor(descriptor)
        const attachments = typeof resolveAttachments === 'function' ? resolveAttachments() : undefined
        const messages = await hydrateAttachmentImages(
          options.messages,
          attachments,
          options.signal,
          (attachment) => this.imageRequestTarget(options.provider, options.model, attachment)
        )
        if (auth.mode === 'oauth' && descriptor.preset?.transport === 'subscription') {
          yield* this.streamSubscription(descriptor, auth, options, messages)
          return
        }
        const protocol = protocols[descriptor.protocol]
        for await (const chunk of protocol.stream({
          descriptor: auth.descriptor,
          apiKey: auth.access,
          model: options.model,
          system: options.system,
          messages,
          tools: options.tools,
          maxTokens: options.maxTokens,
          temperature: options.temperature,
          stop: options.stop,
          reasoningEffort: options.reasoningEffort,
          signal: options.signal,
          fetchImpl: this.fetchImpl
        })) {
          yield chunk
        }
      } catch (error) {
        rethrowLlm(error, LlmError)
      }
    }
  }

  return HubAdapter
}
