/**
 * Policy classes for OAuth presets.
 *
 * A descriptor's BYOK auth is always available. An OAuth preset is a separate
 * opt-in on top of it: the policy records what the vendor's terms allow and
 * whether a route may be enabled without a human decision. `standard` presets
 * default on, `tos-risk` and `manual` never do, and `hub.presets: false`
 * disables all of them. The public edition additionally drops the Claude
 * subscription preset (lib/edition.js).
 */

import { BUILD_EDITION, resolveEdition, subscriptionProviders } from '../edition.js'

export const POLICIES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    label: 'subscription plan',
    risk: 'none',
    defaultEnabled: true,
    description: 'The vendor documents subscription usage for third-party clients; activation still needs an explicit opt-in.'
  }),
  'tos-risk': Object.freeze({
    id: 'tos-risk',
    label: 'account-level TOS risk',
    risk: 'tos',
    defaultEnabled: false,
    description: 'The vendor terms may restrict third-party clients; an account can be blocked, so this route is never on by default.'
  }),
  manual: Object.freeze({
    id: 'manual',
    label: 'manual opt-in',
    risk: 'unknown',
    defaultEnabled: false,
    description: 'No default decision: read the vendor terms and enable the preset explicitly.'
  })
})

export const POLICY_IDS = Object.freeze(Object.keys(POLICIES))

/**
 * @param {string|undefined} id
 */
export function policyFor(id) {
  return id ? POLICIES[id] : undefined
}

/**
 * Whether the descriptor's OAuth preset is active. An explicit `presets.<id>`
 * boolean wins; otherwise the policy's default applies. `hub.presets: false`
 * turns every preset off, which is the escape hatch for the migration.
 *
 * @param {any} descriptor
 * @param {{ hub?: { presets?: boolean }, presets?: Record<string, boolean> }} [config]
 */
export function presetEnabled(descriptor, config = {}) {
  if (!descriptor || !descriptor.preset) return false
  const policy = POLICIES[descriptor.preset.policy]
  if (!policy) return false
  // The public build has no Claude subscription preset, whatever the config says.
  if (!subscriptionProviders([descriptor.preset.provider], resolveEdition(BUILD_EDITION, config?.edition)).length) return false
  if (config?.hub?.presets === false) return false
  const override = config?.presets?.[descriptor.id]
  if (override === true || override === false) return override
  return policy.defaultEnabled
}

/**
 * @param {any} descriptor
 */
export function presetRisk(descriptor) {
  return policyFor(descriptor?.preset?.policy)?.risk || 'unknown'
}
