/**
 * The serve hub: the same HubAdapter and pools the DSH plugin uses, built from
 * the bundled and user descriptors for a local server. The public edition
 * serves API-key routes only; the full edition keeps keyless local routes and
 * a subscription preset only when a grant exists and the preset does not need
 * the profile's consumer acknowledgement (the CLI cannot read that row).
 */

import { createHubAdapterClass } from '../hub/adapter.js'
import { DEFAULT_POOLS, normalizePools } from '../hub/pool.js'

class ServeLlmAdapter {}

export class ServeLlmError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {any} [options]
   */
  constructor(message, code, options = {}) {
    super(message)
    this.name = 'LlmError'
    this.code = code
    Object.assign(this, options)
  }
}

const Hub = createHubAdapterClass({ LlmAdapter: ServeLlmAdapter, LlmError: ServeLlmError })

/**
 * @param {{
 *   descriptors: readonly any[],
 *   edition: 'private'|'public',
 *   keys?: { resolve(name: string): Promise<{ value: string }|undefined> },
 *   store?: { has(provider: string): Promise<boolean> }
 * }} options
 * @returns {Promise<{ descriptors: any[], skipped: Array<{ id: string, reason: string }> }>}
 */
export async function selectServeDescriptors(options) {
  const selected = []
  const skipped = []
  for (const descriptor of options.descriptors || []) {
    if (!descriptor) continue
    if (options.edition === 'public' && descriptor.auth?.type !== 'api-key') {
      skipped.push({ id: descriptor.id, reason: 'the public edition serves API-key routes only' })
      continue
    }
    if (descriptor.auth?.type === 'api-key') {
      let hit
      try {
        hit = await options.keys?.resolve(descriptor.auth.env)
      } catch {
        hit = undefined
      }
      if (hit?.value) selected.push(descriptor)
      else skipped.push({ id: descriptor.id, reason: `missing ${descriptor.auth.env}` })
      continue
    }
    if (descriptor.auth?.type === 'none') {
      selected.push(descriptor)
      continue
    }
    if (descriptor.preset) {
      if (descriptor.preset.policy === 'consumer-oauth') {
        skipped.push({ id: descriptor.id, reason: 'consumer OAuth needs the profile acknowledgement; use an API key' })
        continue
      }
      let granted = false
      try {
        granted = options.store && typeof options.store.has === 'function' ? await options.store.has(descriptor.preset.provider) : false
      } catch {
        granted = false
      }
      if (granted) selected.push(descriptor)
      else skipped.push({ id: descriptor.id, reason: `no ${descriptor.preset.provider} grant` })
      continue
    }
    skipped.push({ id: descriptor.id, reason: 'no usable credential' })
  }
  return { descriptors: selected, skipped }
}

/**
 * The hub routes and pools the server can serve, as model ids a client can send.
 * @param {any} hub
 * @returns {Array<{ id: string, provider: string, name: string }>}
 */
export function serveModels(hub) {
  const models = []
  for (const [id, pool] of hub.pools || []) {
    models.push({ id: `pool/${id}`, provider: 'pool', name: pool.name || `Pool ${id}` })
  }
  for (const id of [...hub.activeRoutes || []].sort()) {
    const descriptor = hub.descriptors.get(id)
    for (const model of descriptor?.models || []) {
      models.push({ id: `${id}/${model.id}`, provider: id, name: model.name || model.id })
    }
  }
  return models
}

/**
 * Build the serve hub over the descriptors.
 * @param {{
 *   descriptors: readonly any[],
 *   edition: 'private'|'public',
 *   keys?: any,
 *   store?: any,
 *   pools?: readonly any[],
 *   hooks?: {
 *     onUsage?: (provider: string, model: string, usage: any, extra: { cacheTtl?: '5m'|'1h', cacheWriteSplit?: { m5: number, h1: number }, account?: string, sessionId?: string, client?: string }) => void,
 *     onRateLimit?: (provider: string, headers: Record<string, string>) => void,
 *     onTurn?: (turn: any) => void
 *   }
 * }} options
 */
export async function buildServeHub(options) {
  const selection = await selectServeDescriptors({
    descriptors: options.descriptors,
    edition: options.edition,
    ...(options.keys ? { keys: options.keys } : {}),
    ...(options.store ? { store: options.store } : {})
  })
  const normalized = normalizePools(options.pools || DEFAULT_POOLS.map(pool => ({ ...pool, members: [...pool.members] })))
  const hub = new Hub(selection.descriptors, {
    edition: options.edition,
    ...(options.keys ? { keys: options.keys } : {}),
    ...(options.store ? { store: options.store } : {}),
    ...(options.hooks?.onUsage ? { onUsage: options.hooks.onUsage } : {}),
    ...(options.hooks?.onRateLimit ? { onRateLimit: options.hooks.onRateLimit } : {}),
    ...(options.hooks?.onTurn ? { onTurn: options.hooks.onTurn } : {}),
    pools: normalized.pools,
    poolContinuation: true,
    firstChunkTimeoutMs: 60_000
  })
  hub.setActiveRoutes(selection.descriptors.map(descriptor => descriptor.id))
  return { hub, descriptors: selection.descriptors, skipped: selection.skipped, models: serveModels(hub), pools: normalized.pools }
}
