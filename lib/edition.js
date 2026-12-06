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

/** Subscription providers the public build ships no route for: it drops them and their named accounts. */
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
 * What a command answers when it is asked for a provider this build does not serve.
 * @param {readonly string[]} wanted
 * @returns {string}
 */
export function notInBuild(wanted) {
  return `${wanted.join(', ')}: not in this build (the public edition has no Claude plan route)`
}

/**
 * The provider a build leaves out that a grant id belongs to: `anthropic` for
 * `anthropic` and for a named account such as `anthropic-work`; undefined when
 * the build serves it.
 * @param {string} provider
 * @param {string} [edition]
 * @returns {string|undefined}
 */
export function missingProvider(provider, edition = BUILD_EDITION) {
  if (!isPublicEdition(edition)) return undefined
  return PUBLIC_WITHOUT.find(id => provider === id || provider.startsWith(`${id}-`))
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
  return providers.filter(provider => missingProvider(String(provider), edition) === undefined)
}
