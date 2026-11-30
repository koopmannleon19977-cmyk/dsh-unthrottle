import { Buffer } from 'node:buffer'

import { ProviderError, code, sanitizeSecrets } from './errors.js'
import { acknowledgementMissing } from './compliance.js'
import { BUILD_EDITION, resolveEdition, subscriptionProviders } from './edition.js'
import { modelInfo, resolvedModelInfo } from './catalog.js'
import * as anthropic from './providers/anthropic.js'
import * as antigravity from './providers/antigravity.js'
import * as openai from './providers/openai.js'
import * as xai from './providers/xai.js'

/** @type {Record<string, { displayName: string, listModels: Function, stream: Function }>} */
export const PROVIDERS = { anthropic, xai, openai, antigravity }

/** Default request-image budget per attachment. */
const DEFAULT_IMAGE_POLICY = { width: 1568, height: 1568, maxBytes: 5 * 1024 * 1024 }
/** Claude 4.7+/5.x supports 2576px images natively without server downscale. */
const CLAUDE_HD_IMAGE_POLICY = { width: 2576, height: 2576, maxBytes: 5 * 1024 * 1024 }

const CATALOG_TTL_MS = 5 * 60 * 1000
const RETRYABLE_CODES = Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])

/**
 * Build a harness `LlmError`. Some harness releases accept failure codes of
 * their own only through the static `fromFailure`; earlier ones offer just the
 * constructor. Feature-detect instead of assuming either, and keep the same
 * facts either way.
 *
 * @param {any} LlmError the installed harness error class
 * @param {string} message
 * @param {string} failureCode
 * @param {{ status?: number, providerRetryAfterMs?: number, requestId?: string, cause?: unknown }} [opts]
 */
export function llmError(LlmError, message, failureCode, opts = {}) {
  if (typeof LlmError.fromFailure === 'function') {
    /** @type {Record<string, any>} */
    const failure = { message, code: failureCode }
    if (opts.status !== undefined) failure.status = opts.status
    if (opts.providerRetryAfterMs !== undefined) failure.providerRetryAfterMs = opts.providerRetryAfterMs
    if (opts.requestId !== undefined) failure.requestId = opts.requestId
    return LlmError.fromFailure(failure, opts.cause !== undefined ? { cause: opts.cause } : undefined)
  }
  return new LlmError(message, failureCode, opts)
}

/**
 * Resolve the request-image policy for a provider/model pair.
 * @param {string} [provider]
 * @param {string} [model]
 */
export function imagePolicyFor(provider, model) {
  if (provider === 'anthropic') {
    const fam = anthropic.modelFamily(model)
    if (fam && ((fam.major !== null && fam.major >= 5) || (fam.major === 4 && (fam.minor ?? 0) >= 7))) {
      return CLAUDE_HD_IMAGE_POLICY
    }
  }
  return DEFAULT_IMAGE_POLICY
}

/**
 * Clamp an image's requested dimensions/bytes against the provider/model policy.
 * @param {string | undefined} provider
 * @param {string | undefined} model
 * @param {{ width?: number, height?: number, bytes?: number } | undefined} image
 */
export function imageTargetFor(provider, model, image) {
  const policy = imagePolicyFor(provider, model)
  return {
    width: Math.min(image?.width || policy.width, policy.width),
    height: Math.min(image?.height || policy.height, policy.height),
    maxBytes: Math.min(image?.bytes || policy.maxBytes, policy.maxBytes)
  }
}

/**
 * A chat attachment reaches the adapter as `{ type: 'image', attachment: ref }`
 * and must leave it as inline bytes, because providers cannot dereference a
 * harness reference. Offloaded images (`block.offloaded === true`) are
 * projected to text placeholders without re-sending bytes, respecting
 * `dsh-compaction-image-offload`. Without the attachment service an attached
 * image degrades to a text placeholder rather than crashing the turn.
 *
 * @param {readonly any[]} messages
 * @param {{ readImageRequest?: Function } | undefined} attachments
 * @param {AbortSignal} [signal]
 * @param {{ width: number, height: number, maxBytes: number } | ((attachment: any) => { width: number, height: number, maxBytes: number })} [policyOrTarget]
 */
export async function hydrateAttachmentImages(messages, attachments, signal, policyOrTarget = DEFAULT_IMAGE_POLICY) {
  const hasOffloaded = (messages || []).some(message => Array.isArray(message?.content)
    && message.content.some(block => block && block.type === 'image' && block.offloaded === true))
  const canHydrate = Boolean(attachments && typeof attachments.readImageRequest === 'function')
  const hasAttachment = canHydrate && (messages || []).some(message => Array.isArray(message?.content)
    && message.content.some(block => block && block.type === 'image' && block.attachment && block.offloaded !== true))
  if (!hasOffloaded && !hasAttachment) return messages

  return Promise.all((messages || []).map(async message => {
    if (!message || !Array.isArray(message.content)) return message
    let changed = false
    const content = []
    for (const block of message.content) {
      if (!block || block.type !== 'image') {
        content.push(block)
        continue
      }
      if (block.offloaded === true) {
        changed = true
        content.push({ type: 'text', text: '[image offloaded to reduce context]' })
        continue
      }
      if (!block.attachment || !canHydrate) {
        content.push(block)
        continue
      }
      changed = true
      try {
        const target = typeof policyOrTarget === 'function'
          ? policyOrTarget(block.attachment)
          : policyOrTarget
        const version = await attachments.readImageRequest(block.attachment, target, signal)
        const bytes = version && version.data
        if (!bytes) throw new Error('empty image')
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: version.mediaType || 'image/jpeg',
            data: Buffer.from(data).toString('base64')
          }
        })
      } catch {
        content.push({ type: 'text', text: '[image attachment unavailable in this build]' })
      }
    }
    return changed ? { ...message, content } : message
  }))
}

/** Map our stable codes onto the harness retry vocabulary. */
export const LLM_CODES = {
  [code.NO_CREDENTIAL]: 'AUTH',
  [code.AUTH]: 'AUTH',
  [code.RATE_LIMIT]: 'RATE_LIMIT',
  [code.QUOTA]: 'QUOTA',
  [code.SERVER]: 'SERVER',
  [code.TIMEOUT]: 'TIMEOUT',
  [code.TRANSPORT]: 'TRANSPORT',
  [code.EMPTY_RESPONSE]: 'EMPTY_RESPONSE',
  [code.PROTOCOL]: 'MALFORMED_RESPONSE',
  [code.UNSUPPORTED]: 'MALFORMED_RESPONSE',
  [code.ABORTED]: 'ABORTED'
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function harnessCode(error) {
  if (error instanceof ProviderError) return LLM_CODES[error.code] || 'TRANSPORT'
  if (error && typeof error === 'object') {
    if (('name' in error && error.name === 'TimeoutError') || ('code' in error && error.code === 'TIMEOUT')) return 'TIMEOUT'
    if ('name' in error && error.name === 'AbortError') return 'ABORTED'
  }
  return 'TRANSPORT'
}

/**
 * Build an immutable retry policy matching `@deepseek-ai/dsh-llm/retry-policy`.
 * Auth, quota, and 4xx request defects are deliberately excluded from retries;
 * Antigravity uses a lower retry cap to stay conservative with Google's limits.
 *
 * @param {string} provider
 */
export function retryPolicyFor(provider) {
  return Object.freeze({
    mode: 'normal',
    // Google and OpenAI plan windows are shared across apps, so both routes
    // retry less aggressively than Claude.
    maxRetries: provider === 'antigravity' || provider === 'openai' ? 2 : 4,
    retryableCodes: RETRYABLE_CODES,
    initialDelayMs: 1000,
    maxDelayMs: 30_000,
    jitterRatio: 0.2
  })
}

/**
 * Providers that are switched on in the row's config. `enabled: false` keeps a
 * route out of the picker; a missing entry stays off too.
 *
 * @param {{ providers?: Record<string, { enabled?: boolean }>, edition?: 'private'|'public' }} [config]
 * @returns {string[]}
 */
export function enabledProviders(config) {
  const entries = (config && config.providers) || {}
  const edition = resolveEdition(BUILD_EDITION, config?.edition)
  return Object.keys(PROVIDERS).filter(provider => {
    // The public build has no Claude subscription route at all, whatever the config says.
    if (!subscriptionProviders([provider], edition).length) return false
    const entry = entries[provider]
    return Boolean(entry) && entry.enabled !== false
  })
}

/**
 * Of the enabled providers, the ones that actually have a grant. A route without
 * a grant is not registered: it would fail every call instead of being absent.
 *
 * A consumer-plan provider whose acknowledgement the row is missing is not
 * registered either; `needsAck` names it so the caller can print the exact
 * config line. The hub preset route is gated by the same acknowledgement.
 *
 * @param {{ has(provider: string): Promise<boolean> }} store
 * @param {{ providers?: Record<string, { enabled?: boolean }>, compliance?: { acknowledged?: unknown } }} [config]
 * @returns {Promise<{ withGrant: string[], withoutGrant: string[], needsAck: string[] }>}
 */
export async function routeSelection(store, config) {
  const withGrant = []
  const withoutGrant = []
  const needsAck = []
  for (const provider of enabledProviders(config)) {
    if (acknowledgementMissing(provider, config)) {
      needsAck.push(provider)
      continue
    }
    if (await store.has(provider)) withGrant.push(provider)
    else withoutGrant.push(provider)
  }
  return { withGrant, withoutGrant, needsAck }
}

/**
 * The prompt-cache lifetime for one Claude request. `auto` follows Claude
 * Code on a subscription: one hour for conversation turns, five minutes for
 * auxiliary requests (titles, compaction) that a harness marks with a purpose.
 *
 * @param {'auto'|'5m'|'1h'|undefined} setting
 * @param {string|undefined} purpose
 * @returns {'5m'|'1h'}
 */
export function resolveCacheTtl(setting, purpose) {
  if (setting === '1h' || setting === '5m') return setting
  if (setting === 'auto') return purpose ? '5m' : '1h'
  return '5m'
}

const RATE_LIMIT_WARN_UTILIZATION = 0.9

/**
 * A warning for the Claude plan's unified rate-limit headers, or `undefined`
 * while the plan is comfortably within its limits. Header names differ by plan
 * state, so every `*-utilization` value and the overall `status` are read.
 *
 * @param {Record<string, string>} headers lower-case `anthropic-ratelimit-unified-*` headers
 * @returns {string|undefined}
 */
export function rateLimitWarning(headers) {
  const prefix = 'anthropic-ratelimit-unified-'
  const status = headers[`${prefix}status`]
  let worst
  for (const [name, value] of Object.entries(headers)) {
    if (!name.startsWith(prefix) || !name.endsWith('-utilization')) continue
    const share = Number(value)
    if (!Number.isFinite(share)) continue
    if (!worst || share > worst.share) worst = { window: name.slice(prefix.length, -'-utilization'.length) || 'plan', share }
  }
  const parts = []
  if (status && status !== 'allowed') parts.push(`status ${status}`)
  if (worst && worst.share >= RATE_LIMIT_WARN_UTILIZATION) parts.push(`${worst.window} window at ${Math.round(worst.share * 100)}%`)
  if (parts.length === 0) return undefined
  const reset = headers[`${prefix}reset`]
  const resetAt = reset && Number.isFinite(Number(reset)) ? `, resets ${new Date(Number(reset) * 1000).toISOString()}` : ''
  return `Claude plan usage: ${parts.join(', ')}${resetAt}`
}

/**
 * Build the adapter class around the harness base classes. The indirection keeps
 * every piece of request/response logic testable without the harness packages:
 * the tests pass stand-ins for `LlmAdapter` and `LlmError`.
 *
 * @param {{ LlmAdapter: any, LlmError: any, attributionHeaders?: () => Record<string, string>,
 *   resolveAttachments?: () => { readImageRequest?: Function } | undefined }} base
 */
export function createAboAdapterClass({ LlmAdapter, LlmError, attributionHeaders, resolveAttachments }) {
  /**
   * Translate a provider error into a harness `LlmError` carrying validated
   * serializable facts (`status`, `providerRetryAfterMs`, `requestId`, `cause`).
   *
   * @param {unknown} error
   * @returns {never}
   */
  function rethrow(error) {
    if (error instanceof LlmError) throw error
    if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') throw error
    if (error instanceof ProviderError) {
      if (error.code === code.ABORTED && error.cause && typeof error.cause === 'object' && 'name' in error.cause && error.cause.name === 'AbortError') {
        throw error.cause
      }
      /** @type {Record<string, any>} */
      const opts = {}
      if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
        opts.status = error.status
      }
      if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
        opts.providerRetryAfterMs = error.retryAfterMs
      }
      if (typeof error.requestId === 'string' && error.requestId.length > 0) {
        opts.requestId = error.requestId
      }
      if (error.cause !== undefined) opts.cause = error.cause

      const message = error.body ? `${error.message}: ${error.body}` : error.message
      const failure = llmError(LlmError, message, harnessCode(error), opts)
      // Keep non-breaking convenience properties for callers/tests inspecting the Error directly.
      if (opts.status !== undefined && failure.status === undefined) failure.status = opts.status
      if (opts.providerRetryAfterMs !== undefined && failure.retryAfterMs === undefined) failure.retryAfterMs = opts.providerRetryAfterMs
      if (error.validationUrl) failure.validationUrl = error.validationUrl
      throw failure
    }
    const message = sanitizeSecrets(error instanceof Error ? error.message : String(error), 300)
    throw llmError(LlmError, message || 'LLM adapter failed', harnessCode(error))
  }

  class AboAdapter extends LlmAdapter {
    /**
     * @param {import('./credentials.js').GrantStore} store
     * @param {{ fetchImpl?: typeof fetch, catalogTtlMs?: number, now?: () => number,
     *   edition?: 'private'|'public',
     *   claudeThinkingDisplay?: 'summarized'|'omitted', claudeCacheTtl?: 'auto'|'5m'|'1h',
     *   onRateLimit?: (provider: string, headers: Record<string, string>) => void,
     *   onUsage?: (provider: string, model: string, usage: any, extra: { cacheTtl?: '5m'|'1h' }) => void }} [options]
     */
    constructor(store, options = {}) {
      super()
      this.store = store
      this.fetchImpl = options.fetchImpl || fetch
      this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS
      this.now = options.now || Date.now
      this.edition = options.edition
      this.claudeThinkingDisplay = options.claudeThinkingDisplay
      this.claudeCacheTtl = options.claudeCacheTtl
      this.onRateLimit = options.onRateLimit
      this.onUsage = options.onUsage
      /** @type {Map<string, { at: number, raw: any[], infos: any[] }>} */
      this.catalogCache = new Map()
    }

    /**
     * Persist an account-level policy block so the provider sends nothing
     * more until the human signs in again. Storing the block must not hide
     * the original failure.
     * @param {string} provider
     * @param {unknown} error
     */
    async recordBlock(provider, error) {
      if (!(error instanceof ProviderError) || !error.blockReason) return
      try {
        await this.store.block(provider, { reason: error.blockReason })
      } catch {
        // The request already failed with the provider's own explanation.
      }
    }

    /** @param {string} provider */
    providerInfo(provider) {
      const module = PROVIDERS[provider]
      return { id: provider, name: module ? module.displayName : provider }
    }

    /** @param {string} provider */
    providerRetryPolicy(provider) {
      return retryPolicyFor(provider)
    }

    /**
     * Report the exact image dimensions and byte cap used during hydration so
     * the harness token meter agrees with what goes over the wire.
     *
     * @param {string} provider
     * @param {string} model
     * @param {{ width: number, height: number, bytes: number }} image
     */
    imageRequestTarget(provider, model, image) {
      return imageTargetFor(provider, model, image)
    }

    /**
     * @param {string} provider
     * @param {AbortSignal} [signal]
     */
    async listModels(provider, signal) {
      const module = PROVIDERS[provider]
      if (!module) return []
      signal?.throwIfAborted?.()

      const cached = this.catalogCache.get(provider)
      if (cached && this.now() - cached.at < this.catalogTtlMs) {
        return cached.infos
      }

      const headers = typeof attributionHeaders === 'function' ? attributionHeaders() : undefined
      const fetchCatalog = async (rejectedAccess) => {
        const grant = await this.store.fresh(provider, rejectedAccess ? { force: true, rejectedAccess, signal } : { signal })
        try {
          return await module.listModels(grant.access, this.fetchImpl, { ...(headers ? { headers } : {}), ...(this.edition ? { edition: this.edition } : {}), signal })
        } catch (error) {
          if (error instanceof ProviderError && error.status === 401) error.rejectedAccess = grant.access
          throw error
        }
      }

      try {
        let raw
        try {
          raw = await fetchCatalog(undefined)
        } catch (error) {
          if (error instanceof ProviderError && error.status === 401 && error.rejectedAccess && !signal?.aborted) {
            raw = await fetchCatalog(error.rejectedAccess)
          } else {
            await this.recordBlock(provider, error)
            throw error
          }
        }
        const infos = raw.map(model => modelInfo(provider, model.id, model.name, { description: model.description }))
        this.catalogCache.set(provider, { at: this.now(), raw, infos })
        return infos
      } catch (error) {
        if (cached && !signal?.aborted) return cached.infos
        rethrow(error)
      }
    }

    /**
     * @param {string} provider
     * @param {string} model
     * @param {AbortSignal} [signal]
     */
    async resolveModel(provider, model, signal) {
      signal?.throwIfAborted?.()
      if (!PROVIDERS[provider]) rethrow(new ProviderError(`unknown provider ${provider}`, code.UNSUPPORTED))
      const cached = this.catalogCache.get(provider)
      const live = cached?.raw?.find(entry => entry && entry.id === model)
      return resolvedModelInfo(provider, model, live?.name, live || {})
    }

    /**
     * @param {any} options
     */
    async *stream(options) {
      const module = PROVIDERS[options.provider]
      if (!module) rethrow(new ProviderError(`unknown provider ${options.provider}`, code.UNSUPPORTED))

      const headers = typeof attributionHeaders === 'function' ? attributionHeaders() : undefined
      const attachments = typeof resolveAttachments === 'function' ? resolveAttachments() : undefined
      const messages = await hydrateAttachmentImages(
        options.messages,
        attachments,
        options.signal,
        (attachment) => this.imageRequestTarget(options.provider, options.model, attachment)
      )
      const sessionId = options.sessionId || options.session_id || options.conversationId
      const claude = options.provider === 'anthropic'
      // Every route reports the rate-limit headers it answers with; the usage
      // tracker decides what it can parse (Claude unified, xAI/ChatGPT generic).
      const onRateLimit = typeof this.onRateLimit === 'function'
        ? (/** @type {Record<string, string>} */ rateHeaders) => this.onRateLimit(options.provider, rateHeaders)
        : undefined

      /** @type {string | undefined} */
      let rejectedAccess
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let grant
        try {
          grant = await this.store.fresh(options.provider, { ...(rejectedAccess ? { force: true, rejectedAccess } : {}), signal: options.signal })
        } catch (error) {
          rethrow(error)
        }

        let yielded = false
        try {
          for await (const chunk of module.stream({
            access: grant.access,
            model: options.model,
            system: options.system,
            messages,
            tools: options.tools,
            maxTokens: options.maxTokens,
            temperature: options.temperature,
            stop: options.stop,
            reasoningEffort: options.reasoningEffort,
            ...(sessionId ? { sessionId } : {}),
            ...(options.purpose ? { purpose: options.purpose } : {}),
            ...(grant.subject ? { accountId: grant.subject } : {}),
            ...(claude && this.claudeThinkingDisplay ? { thinkingDisplay: this.claudeThinkingDisplay } : {}),
            ...(claude ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {}),
            ...(this.edition ? { edition: this.edition } : {}),
            ...(onRateLimit ? { onRateLimit } : {}),
            signal: options.signal,
            fetchImpl: this.fetchImpl,
            ...(headers ? { headers } : {})
          })) {
            yielded = true
            if (chunk && chunk.type === 'usage' && chunk.usage && typeof this.onUsage === 'function') {
              try {
                this.onUsage(options.provider, options.model, chunk.usage, claude ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {})
              } catch {
                // statistics only
              }
            }
            yield chunk
          }
          return
        } catch (error) {
          if (attempt === 0 && !yielded && !options.signal?.aborted && error instanceof ProviderError && error.status === 401) {
            rejectedAccess = grant.access
            continue
          }
          await this.recordBlock(options.provider, error)
          rethrow(error)
        }
      }
    }
  }

  return AboAdapter
}
