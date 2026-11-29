/**
 * Rolling time-to-first-token samples per provider, for the cockpit and for the
 * pool's routing signals.
 *
 * One sample is the time from a call's start to its first streamed chunk. The
 * book keeps a bounded window per provider so the page can show p50/p95 without
 * storing prompt or answer data. Percentiles are nearest-rank on the window.
 * `p50`/`p95` read one provider without building the whole summary; the pool
 * accepts them directly as `signals.latencyP95`.
 */

export const LATENCY_WINDOW = 100

/**
 * @param {readonly number[]} sorted
 * @param {number} q
 */
function percentile(sorted, q) {
  if (!sorted.length) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))
  return sorted[index]
}

/**
 * @param {{ limit?: number }} [options]
 */
export function createLatencyBook({ limit = LATENCY_WINDOW } = {}) {
  /** @type {Map<string, number[]>} */
  const samples = new Map()

  /**
   * The nearest-rank percentile of one provider, undefined without samples.
   * A closure, so it can be handed over as a pool signal without binding.
   * @param {string} provider
   * @param {number} q
   * @returns {number|undefined}
   */
  function percentileOf(provider, q) {
    const list = samples.get(provider)
    if (!list || list.length === 0) return undefined
    return percentile([...list].sort((a, b) => a - b), q)
  }

  return {
    /**
     * @param {string} provider
     * @param {number} ms
     */
    record(provider, ms) {
      if (typeof provider !== 'string' || !provider.trim()) return
      if (!Number.isFinite(ms) || ms < 0) return
      const list = samples.get(provider) || []
      list.push(Math.round(ms))
      if (list.length > limit) list.splice(0, list.length - limit)
      samples.set(provider, list)
    },
    /**
     * The median time to first token of one provider, undefined without samples.
     * @param {string} provider
     * @returns {number|undefined}
     */
    p50(provider) {
      return percentileOf(provider, 0.5)
    },
    /**
     * The 95th percentile time to first token of one provider, undefined
     * without samples. Feeds `signals.latencyP95`.
     * @param {string} provider
     * @returns {number|undefined}
     */
    p95(provider) {
      return percentileOf(provider, 0.95)
    },
    /**
     * @returns {Array<{ provider: string, samples: number, p50: number, p95: number }>}
     */
    summary() {
      /** @type {Array<{ provider: string, samples: number, p50: number, p95: number }>} */
      const out = []
      for (const [provider, list] of samples) {
        if (!list.length) continue
        const sorted = [...list].sort((a, b) => a - b)
        out.push({
          provider,
          samples: list.length,
          p50: percentile(sorted, 0.5),
          p95: percentile(sorted, 0.95)
        })
      }
      out.sort((a, b) => a.provider.localeCompare(b.provider))
      return out
    },
    clear() {
      samples.clear()
    }
  }
}
