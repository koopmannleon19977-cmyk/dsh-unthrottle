/**
 * Edition split: the public build ships without the Claude subscription route
 * (OAuth preset, sign-in, and the Claude-Code identity the route needs); the
 * private build keeps all of it.
 *
 * The edition is a build-time fact, not a setting: `scripts/build-public.mjs`
 * rewrites BUILD_EDITION in the packaged copy. A row's config may only narrow
 * a build, never widen it, so a public package cannot be turned private by
 * editing its config.
 */

export const BUILD_EDITION = 'public'

/** Subscription providers the Claude-free public build keeps. */
export const PUBLIC_WITHOUT = Object.freeze(['anthropic'])

/**
 * @param {string} [build] the build-time edition
 * @param {string} [requested] `edition` from the row config
 * @returns {'private'|'public'}
 */
export function resolveEdition(build = BUILD_EDITION, requested) {
  if (build === 'public' || requested === 'public') return 'public'
  return 'private'
}

/** @param {string} [edition] */
export function isPublicEdition(edition = BUILD_EDITION) {
  return edition === 'public'
}

/**
 * The subscription providers a build may offer at all. A named account
 * (`anthropic-work`) belongs to its provider, so the public build drops it too.
 * @template T
 * @param {readonly T[]} providers
 * @param {string} [edition]
 * @returns {T[]}
 */
export function subscriptionProviders(providers, edition = BUILD_EDITION) {
  const dropped = (/** @type {T} */ provider) => PUBLIC_WITHOUT.some(id => String(provider) === id || String(provider).startsWith(`${id}-`))
  return isPublicEdition(edition) ? providers.filter(provider => !dropped(provider)) : [...providers]
}
