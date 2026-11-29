/**
 * Reasoning effort across routes.
 *
 * DSH asks a route for one effort id, and not every model offers it: the
 * harness level `xhigh` does not exist on Grok 4.5 or the ChatGPT preview
 * ladder, and a request must then run at the nearest lower level the model does
 * offer instead of losing its reasoning setting silently.
 */

/** Effort levels from the plainest to the deepest a route may accept. */
const LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** @param {unknown} value */
function lower(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * Map a requested reasoning effort onto the levels one model supports.
 *
 * An exact hit is passed through unchanged. A supported lower level is used
 * when the wish is not offered (`xhigh` -> `high` -> `medium` -> `low`); an
 * unknown level, an empty support list or a wish already at the bottom yields
 * no effort, which callers send as "no reasoning field". `off`, a missing wish
 * and junk input never throw.
 *
 * @param {unknown} requested effort id the harness asked for
 * @param {unknown} supportedEfforts effort ids the model accepts
 * @returns {{ effort?: string, dropped: boolean }} `dropped` is true when the
 *   wish was not available verbatim, either mapped down or omitted.
 */
export function mapReasoningEffort(requested, supportedEfforts) {
  const wanted = lower(requested)
  if (!wanted || wanted === 'off') return { dropped: false }
  const supported = Array.isArray(supportedEfforts)
    ? supportedEfforts.map(lower).filter(Boolean)
    : []
  if (supported.length === 0) return { dropped: true }
  if (supported.includes(wanted)) return { effort: wanted, dropped: false }
  const rank = LADDER.indexOf(wanted)
  if (rank < 0) return { dropped: true }
  for (let down = rank - 1; down >= 0; down -= 1) {
    const candidate = LADDER[down]
    if (supported.includes(candidate)) return { effort: candidate, dropped: true }
  }
  return { dropped: true }
}
