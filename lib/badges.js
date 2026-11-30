/**
 * The badge a model listing carries into the harness model picker.
 *
 * `LlmAdapter.listModels` may return `badge: { text: LocalizedText, tone }`;
 * `resolveModel` omits it, the runtime copies it unvalidated and the model
 * catalog keeps it for every registered route, plugin routes included. The
 * tones the host knows are exactly `neutral`, `info`, `success` and `warning`
 * (there is no danger tone), and `LocalizedText` is a string or an
 * `{ en, [locale] }` object.
 */

/** Share from which a plan badge turns into a warning. */
const NEAR_LIMIT = 0.8
/** Share at which a plan is practically spent; it changes the notification band. */
const ALMOST_SPENT = 0.95

/**
 * @typedef {{
 *   planUtilization?: number,
 *   planWindow?: string,
 *   overage?: boolean,
 *   cooling?: boolean,
 *   policy?: string,
 *   prepaid?: boolean
 * }} BadgeInput
 */

/**
 * The badge for one route or pool row, or undefined when there is nothing
 * worth reporting. Precedence: overage, then a pool whose members are cooling,
 * then a plan reading, then the pool's routing policy. A prepaid route has no
 * plan window of its own, so its reading is never shown as a plan percentage.
 *
 * @param {BadgeInput} [input]
 * @returns {{ text: { en: string, de: string }, tone: 'neutral'|'info'|'warning' }|undefined}
 */
export function badgeFor(input = {}) {
  if (input.overage) return { text: { en: 'overage', de: 'Überzug' }, tone: 'warning' }
  if (input.cooling) return { text: { en: 'paused', de: 'Pause' }, tone: 'neutral' }
  const utilization = input.planUtilization
  if (!input.prepaid && typeof utilization === 'number' && Number.isFinite(utilization)) {
    const percent = Math.round(utilization * 100)
    const label = input.planWindow ? `${input.planWindow} ${percent} %` : `${percent} %`
    return { text: { en: label, de: label }, tone: percent >= NEAR_LIMIT * 100 ? 'warning' : 'info' }
  }
  if (input.policy) return { text: { en: input.policy, de: input.policy }, tone: 'info' }
  return undefined
}

/**
 * The band a plan reading belongs to, so a listing refresh is emitted only when
 * the badge would change: `overage`, `95`, `80`, `under`, or undefined without
 * a plan reading.
 *
 * @param {BadgeInput} [input]
 * @returns {'overage'|'95'|'80'|'under'|undefined}
 */
export function planBand(input = {}) {
  if (input.overage) return 'overage'
  const utilization = input.planUtilization
  if (input.prepaid || typeof utilization !== 'number' || !Number.isFinite(utilization)) return undefined
  if (utilization >= ALMOST_SPENT) return '95'
  if (utilization >= NEAR_LIMIT) return '80'
  return 'under'
}
