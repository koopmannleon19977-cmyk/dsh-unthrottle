/**
 * What the Claude subscription meter weighs, learned from the plan's own
 * answers.
 *
 * lib/plan-rate.js turns "the window grew by y" and "the calls in between were
 * worth u list-price dollars" into dollars per percent, assuming the plan weighs
 * token classes like the API price list. This module asks the user's own
 * intervals instead.
 *
 * Model. Every interval of a plan window carries its growth y (a fraction of
 * the window, 0..1) and, per token class c, two sums over its calls: x_c, the
 * class's tokens weighted by the call model's list INPUT price per token (so
 * Opus, Sonnet, Haiku, Fable and Mythos calls are comparable), and l_c, the class's
 * value at the call's own list rate (cache read rate, 5m or 1h write rate,
 * output rate). The list-price model of the plan rate says
 *
 *     y  ~  k * sum_c l_c        (k = window share per list-price dollar)
 *
 * and this module fits the same growth with free nonnegative weights:
 *
 *     y  ~  sum_c beta_c * x_c,    beta_c >= 0
 *
 * by nonnegative least squares (Lawson-Hanson active set, nnls).
 *
 * Reference. The interesting question is how the plan meters a class relative
 * to its list price, so the reported weight of a class is
 *
 *     r_c = beta_c / (k * listMult_c),    listMult_c = sum l_c / sum x_c
 *
 * where k is the pooled ratio estimator on the training blocks (window share per
 * list-price dollar, the same estimator lib/plan-rate.js runs over every
 * interval) and listMult_c the class's list multiplier in this data
 * (1 for input, 0.05-0.1 for a cache read, 1.25 for a 5m write, 2 for a 1h
 * write, 5 for output). r_c = 1 is "metered exactly like its list price". The
 * older relative-to-input multiplier is only shown, as r_c * listMult_c.
 *
 * Why not relative to input: an agent turn is ~95 % cache reads and well under
 * 5 % uncached input, so beta_input is barely identified and every ratio divided
 * by it inherits that uncertainty. k comes from all intervals and is well
 * determined; only the class weight itself stays uncertain.
 *
 * Gate. The estimate is ready only when
 * - at least 30 intervals carry features and they form at least 15 blocks (see
 *   below);
 * - a class whose share of the interval cost (feature mass times its list
 *   weight, that is its share of the list-price dollars in the data) is at
 *   least 5 % passes a 90 % bootstrap interval with a half-width below 25 % of
 *   its estimate;
 * - the newest fifth of the blocks (at least 3) - held out of the fit, the
 *   normalisation, the bootstrap and the grade - is predicted at least as well as
 *   the list-price model predicts it, with a margin of a tenth in both
 *   directions: the meter must win the held-out blocks by 10 % to take over, and
 *   may lose by 10 % before it hands back, so a plan whose metering sits on the
 *   boundary does not flap;
 * - the fit's residual, on the training blocks alone, stays below 25 % of the
 *   growth they explain.
 * A class below 5 % of the cost - a 5m write that only appears in the rare
 * background call - is reported as "too little data" and never blocks ready;
 * it keeps the list-price weight.
 *
 * Blocks. A single call moves the window by far less than the 0.01 step the
 * headers resolve, so one interval's growth is mostly rounding. The rounding of
 * consecutive readings telescopes, so the fit runs on blocks of consecutive
 * intervals summing to 5 % of the window (oldest first), and the bootstrap
 * resamples blocks.
 *
 * Rounding floor, and why 25 %. The two decimals give each reading an error of
 * at most 0.005, so a block's growth, the difference of two rounded readings,
 * carries a standard error of about 0.004. A block sums to at least 0.05 of the
 * window, so rounding alone is about 8 % of a block's growth; 25 % allows three
 * times that for another client's use that slipped past the gap filters and for
 * a model that is close but not exact, while a fit that explains almost nothing
 * still fails.
 *
 * Limits, stated plainly:
 * - Readings have two decimals, so the fit needs about 0.75 of a window of
 *   observed growth in total (15 blocks of 5 %) and spread: intervals that all
 *   have the same class mix are collinear, which shows as wide intervals and
 *   therefore as learning. A 7-day window can take a while to get there.
 * - The bootstrap resamples training blocks as if independent. Blocks that are not
 *   contiguous (another client's growth was skipped between them) carry the
 *   rounding of both ends; the intervals reported are an approximation, not a
 *   guarantee.
 * - The out-of-sample check holds out the newest fifth of the blocks, so a plan
 *   that changed its metering only in the last hour is a fallback, not a fit.
 * - When the API reports its own 5m/1h split of a cache write, lib/cockpit/
 *   prices.js prices and weighs the classes with that split; without it a call
 *   counts entirely under the TTL it asked for.
 * - The weights are per account and window: another plan tier or a changed
 *   meter shows up only as the old intervals age out (14 days).
 * - Growth caused by an outside client that slipped past the plan-rate gap
 *   filters biases the small classes upward.
 * - Tokens per percent use the family with the most feature mass; a mixed
 *   account sees an average of what one percent buys, not a promise.
 */

/** Token classes of a feature vector, in order. */
export const CLASSES = Object.freeze(['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'])
/** Intervals with features needed before a meter is offered. */
export const METER_MIN_INTERVALS = 30
/** Window growth at which a block of consecutive intervals is closed. */
export const METER_BLOCK_GROWTH = 0.05
/** Blocks needed before a meter is offered. */
export const METER_MIN_BLOCKS = 15
/** Largest confidence half-width, as a share of the estimate. */
export const METER_MAX_HALF_WIDTH = 0.25
/** Bootstrap resamples. */
export const METER_BOOTSTRAP = 200
/** Seed of the bootstrap generator. */
export const METER_SEED = 0x5eed
/** Width of the reported confidence interval. */
export const METER_CONFIDENCE = 0.9
/** Smallest share of the interval cost at which a class is gated at all. */
export const METER_MIN_COST_SHARE = 0.05
/** Newest share of the blocks held out of the fit for the check. */
export const METER_HOLDOUT_SHARE = 0.2
/** Fewest blocks held out, however short the history. */
export const METER_MIN_HOLDOUT = 3
/** Largest residual, as a share of the growth the fit explains. */
export const METER_MAX_RELATIVE_RESIDUAL = 0.25
/** Factor by which the meter must win the held-out blocks to take over, and may lose before it hands back. */
export const METER_SWITCH_MARGIN = 1.1

/**
 * @typedef {{ estimate: number, lo: number, hi: number }} Multiplier
 * @typedef {{ meter: number, list: number, relative: number, blocks: number, heldOut: number }} MeterErrors Held-out RMS errors of the meter and of the list-price model, and the fit's training residual over the training growth
 * @typedef {'input'|'cacheRead'|'cacheWrite5m'|'cacheWrite1h'|'output'} ClassName
 * @typedef {{
 *   status: 'ready' | 'learning',
 *   intervals: number,
 *   needed: number,
 *   model: 'meter' | 'list',
 *   modelReason: string,
 *   reason?: string,
 *   errors?: MeterErrors,
 *   costShare?: Partial<Record<ClassName, number>>,
 *   excluded?: ClassName[],
 *   multipliers?: Partial<Record<Exclude<ClassName, 'input'>, Multiplier>>,
 *   ofInput?: Partial<Record<Exclude<ClassName, 'input'>, Multiplier>>,
 *   tokensPerPercent?: Partial<Record<ClassName, number>>,
 *   inputUsdPerMTok?: number,
 *   weights?: number[],
 *   scale?: number,
 *   ratio?: number
 * }} MeterReport
 */

/**
 * Deterministic generator in [0, 1).
 * @param {number} seed
 */
export function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Solves the passive-set subproblem G[P,P] s = h[P] by Gaussian elimination
 * with partial pivoting; undefined when it is singular.
 * @param {number[][]} gram
 * @param {number[]} h
 * @param {boolean[]} passive
 * @returns {number[]|undefined} full length, zero outside the passive set
 */
function solvePassive(gram, h, passive) {
  const idx = passive.flatMap((on, j) => (on ? [j] : []))
  const k = idx.length
  const out = new Array(h.length).fill(0)
  if (k === 0) return out
  const scale = Math.max(...idx.map(j => Math.abs(gram[j][j])), Number.MIN_VALUE)
  const m = idx.map(i => [...idx.map(j => gram[i][j]), h[i]])
  for (let col = 0; col < k; col += 1) {
    let pivot = col
    for (let row = col + 1; row < k; row += 1) if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) pivot = row
    if (Math.abs(m[pivot][col]) <= 1e-11 * scale) return undefined
    ;[m[col], m[pivot]] = [m[pivot], m[col]]
    for (let row = col + 1; row < k; row += 1) {
      const factor = m[row][col] / m[col][col]
      for (let c = col; c <= k; c += 1) m[row][c] -= factor * m[col][c]
    }
  }
  for (let row = k - 1; row >= 0; row -= 1) {
    let sum = m[row][k]
    for (let c = row + 1; c < k; c += 1) sum -= m[row][c] * out[idx[c]]
    out[idx[row]] = sum / m[row][row]
  }
  return out
}

/**
 * Lawson-Hanson on the normal equations G = A'A, h = A'b.
 * @param {number[][]} gram
 * @param {number[]} h
 * @returns {number[]}
 */
function nnlsGram(gram, h) {
  const n = h.length
  const x = new Array(n).fill(0)
  const passive = new Array(n).fill(false)
  const blocked = new Array(n).fill(false)
  const eps = 1e-10 * Math.max(...h.map(Math.abs), Number.MIN_VALUE)
  const limit = 10 * n + 10
  for (let outer = 0; outer < limit; outer += 1) {
    let t = -1
    let best = eps
    for (let j = 0; j < n; j += 1) {
      if (passive[j] || blocked[j]) continue
      let w = h[j]
      for (let k = 0; k < n; k += 1) w -= gram[j][k] * x[k]
      if (w > best) {
        best = w
        t = j
      }
    }
    if (t < 0) break
    passive[t] = true
    for (let inner = 0; inner < limit; inner += 1) {
      const s = solvePassive(gram, h, passive)
      if (!s) {
        passive[t] = false
        blocked[t] = true
        break
      }
      let alpha = Number.POSITIVE_INFINITY
      let drop = -1
      for (let j = 0; j < n; j += 1) {
        if (passive[j] && s[j] <= 0) {
          const step = x[j] / (x[j] - s[j])
          if (step < alpha) {
            alpha = step
            drop = j
          }
        }
      }
      if (drop < 0) {
        for (let j = 0; j < n; j += 1) x[j] = s[j]
        break
      }
      for (let j = 0; j < n; j += 1) x[j] += alpha * (s[j] - x[j])
      x[drop] = 0
      passive[drop] = false
      for (let j = 0; j < n; j += 1) if (passive[j] && x[j] <= 0) { x[j] = 0; passive[j] = false }
    }
  }
  return x
}

/**
 * Nonnegative least squares: the x >= 0 that minimizes |A x - b|, by the
 * Lawson-Hanson active-set method. A column that is collinear with ones already
 * in the solution stays at zero.
 * @param {ReadonlyArray<ReadonlyArray<number>>} a rows of the design matrix
 * @param {ReadonlyArray<number>} b
 * @returns {{ x: number[], residual: number }}
 */
export function nnls(a, b) {
  const n = a[0]?.length ?? 0
  const gram = Array.from({ length: n }, () => new Array(n).fill(0))
  const h = new Array(n).fill(0)
  for (let r = 0; r < a.length; r += 1) {
    const row = a[r]
    for (let i = 0; i < n; i += 1) {
      h[i] += row[i] * b[r]
      for (let j = 0; j < n; j += 1) gram[i][j] += row[i] * row[j]
    }
  }
  const x = nnlsGram(gram, h)
  let residual = 0
  for (let r = 0; r < a.length; r += 1) {
    let fit = 0
    for (let i = 0; i < n; i += 1) fit += a[r][i] * x[i]
    residual += (fit - b[r]) ** 2
  }
  return { x, residual: Math.sqrt(residual) }
}

/**
 * @param {ReadonlyArray<number>} sorted
 * @param {number} q 0..1
 */
function quantile(sorted, q) {
  if (sorted.length === 1) return sorted[0]
  const at = q * (sorted.length - 1)
  const low = Math.floor(at)
  const high = Math.min(sorted.length - 1, low + 1)
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low)
}

/**
 * The block rule: consecutive intervals summed into blocks of about target
 * window growth, a remainder below the target joining the last block. Exported
 * because the out-of-sample check and its tests rebuild the same blocks.
 * @param {ReadonlyArray<ReadonlyArray<any>>} rows intervals with features
 * @param {number} [target]
 * @returns {{ y: number, x: number[], l: number[], intervals: number }[]}
 */
export function meterBlocks(rows, target = METER_BLOCK_GROWTH) {
  /** @type {{ y: number, x: number[], l: number[], intervals: number }[]} */
  const blocks = []
  /** @type {{ y: number, x: number[], l: number[], intervals: number } | undefined} */
  let open
  for (const row of [...rows].sort((a, b) => a[0] - b[0])) {
    open ??= { y: 0, x: CLASSES.map(() => 0), l: CLASSES.map(() => 0), intervals: 0 }
    open.y += row[1]
    open.intervals += 1
    row[3].forEach((/** @type {number} */ value, /** @type {number} */ c) => { open.x[c] += value })
    row[4].forEach((/** @type {number} */ value, /** @type {number} */ c) => { open.l[c] += value })
    if (open.y >= target) {
      blocks.push(open)
      open = undefined
    }
  }
  if (open) {
    const last = blocks.at(-1)
    if (!last) blocks.push(open)
    else {
      last.y += open.y
      last.intervals += open.intervals
      open.x.forEach((value, c) => { last.x[c] += value })
      open.l.forEach((value, c) => { last.l[c] += value })
    }
  }
  return blocks
}

/** Every entry must be a finite, non-negative number. */
const finiteNonNegative = (/** @type {unknown} */ value) => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** @param {unknown} entry */
const hasFeatures = (entry) =>
  Array.isArray(entry) && entry.length === 6 &&
  Array.isArray(entry[3]) && entry[3].length === CLASSES.length && entry[3].every(finiteNonNegative) && entry[3].some(value => value > 0) &&
  Array.isArray(entry[4]) && entry[4].length === CLASSES.length && entry[4].every(finiteNonNegative) && entry[4].some(value => value > 0) &&
  typeof entry[5] === 'number' && Number.isFinite(entry[5]) && entry[5] > 0

/** A number as the reason text shows it: three significant digits, no exponent noise. */
const shown = (/** @type {number} */ value) => Number(value.toPrecision(3)).toString()

/** @param {ReadonlyArray<number>} values */
const rms = (values) => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / (values.length || 1))

/**
 * The class weights of one account and window from its stored intervals
 * ([at, share, usd, features, listed, price]; see lib/plan-rate.js).
 * @param {ReadonlyArray<ReadonlyArray<any>>} intervals
 * @param {{ scale?: number, bootstrap?: number, seed?: number, minIntervals?: number, minBlocks?: number, blockGrowth?: number, maxHalfWidth?: number, confidence?: number, minCostShare?: number, holdoutShare?: number, minHoldout?: number, maxRelativeResidual?: number, oosFactor?: number, inUse?: boolean, switchMargin?: number }} [options]
 * @returns {MeterReport}
 */
export function estimateMeter(intervals, options = {}) {
  const needed = options.minIntervals ?? METER_MIN_INTERVALS
  const resamples = options.bootstrap ?? METER_BOOTSTRAP
  const maxHalfWidth = options.maxHalfWidth ?? METER_MAX_HALF_WIDTH
  const confidence = options.confidence ?? METER_CONFIDENCE
  const minCostShare = options.minCostShare ?? METER_MIN_COST_SHARE
  const rows = intervals.filter(hasFeatures)
  const count = rows.length
  /**
   * A report that keeps list-price weighting, with the reason it has to.
   * @param {string|undefined} reason
   * @param {Record<string, any>} [extra]
   * @returns {MeterReport}
   */
  const listOnly = (reason, extra = {}) => ({
    status: 'learning',
    intervals: count,
    needed,
    model: 'list',
    modelReason: reason && reason.startsWith('meter worse out of sample') ? reason : 'meter learning',
    ...(reason ? { reason } : {}),
    ...extra
  })
  if (count < needed) return listOnly(`${count}/${needed} intervals`)

  const blocks = meterBlocks(rows, options.blockGrowth ?? METER_BLOCK_GROWTH)
  const minBlocks = options.minBlocks ?? METER_MIN_BLOCKS
  if (blocks.length < minBlocks) return listOnly(`${blocks.length}/${minBlocks} blocks of observed growth`)
  // The newest fifth of the blocks is held out. It never enters the fit, the
  // normalisation, the bootstrap or the grade: the meter is judged on blocks it
  // has not seen, and the newest metering regime is what it has to predict.
  const holdout = Math.min(
    blocks.length - 2,
    Math.max(options.minHoldout ?? METER_MIN_HOLDOUT, Math.ceil(blocks.length * (options.holdoutShare ?? METER_HOLDOUT_SHARE)))
  )
  if (holdout < 1) return listOnly('too few blocks for an out-of-sample check')
  const train = blocks.slice(0, blocks.length - holdout)
  const held = blocks.slice(blocks.length - holdout)
  const trainY = train.reduce((sum, block) => sum + block.y, 0)
  const trainL = train.reduce((sum, block) => sum + block.l.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0), 0)
  // The reference is the pooled ratio estimator on the training blocks: window
  // share per list-price dollar, measured on the four fifths the meter is fitted
  // on, so nothing from the hold-out reaches the weights, the gate or the scale.
  // The scale a caller passes (the plan rate's, over every interval) is only the
  // fallback for a training set that carries no list price at all.
  const scale = trainY > 0 && trainL > 0
    ? trainY / trainL
    : typeof options.scale === 'number' && Number.isFinite(options.scale) && options.scale > 0 ? options.scale : undefined
  if (scale === undefined) return listOnly('no list price in the intervals')
  const present = CLASSES.map((_, c) => train.some(block => block.x[c] > 0))
  if (!present[0]) return listOnly('no uncached input in the intervals')
  const cols = present.flatMap((on, c) => (on ? [c] : []))

  // The class's own list multiplier in the training data: list dollars over
  // input-price dollars. This is what r_c is measured against, so it may vary by
  // model, and the cost share decides which classes are gated at all.
  const massX = CLASSES.map((_, c) => train.reduce((sum, block) => sum + block.x[c], 0))
  const massL = CLASSES.map((_, c) => train.reduce((sum, block) => sum + block.l[c], 0))
  const listMult = CLASSES.map((_, c) => (massX[c] > 0 ? massL[c] / massX[c] : 1))
  const totalL = massL.reduce((sum, value) => sum + value, 0)
  /** @type {Partial<Record<ClassName, number>>} */
  const costShare = {}
  CLASSES.forEach((name, c) => {
    if (massL[c] > 0 && totalL > 0) costShare[/** @type {ClassName} */ (name)] = massL[c] / totalL
  })
  const gated = CLASSES.map((name, c) => (costShare[/** @type {ClassName} */ (name)] ?? 0) >= minCostShare)
  const excluded = CLASSES.filter((name, c) => c > 0 && !gated[c]).map(name => /** @type {ClassName} */ (name))

  const norm = cols.map(c => Math.sqrt(train.reduce((sum, block) => sum + block.x[c] ** 2, 0)) || 1)
  const design = train.map(block => cols.map((c, k) => block.x[c] / norm[k]))
  const y = train.map(block => block.y)
  /**
   * Betas in input-price dollars, as { class, beta }.
   * @param {ReadonlyArray<number>} scaled betas in cols order
   */
  const betasOf = (scaled) => cols.map((c, k) => ({ c, beta: scaled[k] / norm[k] }))

  const fit = nnls(design, y)
  const beta = CLASSES.map(() => 0)
  for (const entry of betasOf(fit.x)) beta[entry.c] = entry.beta
  // A gated class uses its fitted weight; every other class keeps the
  // list-price weight, so the fallback is exactly the list model for that class.
  const weights = CLASSES.map((_, c) => (gated[c] && present[c] ? beta[c] : scale * listMult[c]))
  // What one list-price dollar costs the plan in this account's mix, relative to
  // the list-price model: 1 means the two agree on average.
  const weightSum = CLASSES.reduce((sum, _, c) => sum + weights[c] * massX[c], 0)
  const ratio = scale > 0 && totalL > 0 ? weightSum / (scale * totalL) : 1

  // The fit's residual against the growth it explains, and the out-of-sample
  // check: the very weights that would be delivered predict the held-out blocks,
  // so a class left at its list weight is judged at its list weight.
  const growthRms = rms(y)
  // nnls reports the L2 norm of the residual; the threshold compares RMS values.
  const relative = growthRms > 0 ? (fit.residual / Math.sqrt(train.length || 1)) / growthRms : Number.POSITIVE_INFINITY
  const meterErr = held.map(block => block.y - CLASSES.reduce((sum, _, c) => sum + weights[c] * block.x[c], 0))
  const listErr = held.map(block => block.y - scale * block.l.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0))
  /** @type {MeterErrors} */
  const errors = { meter: rms(meterErr), list: rms(listErr), relative, blocks: blocks.length, heldOut: holdout }

  const random = mulberry32(options.seed ?? METER_SEED)
  /** @type {number[][]} */
  const draws = CLASSES.map(() => [])
  for (let round = 0; round < resamples; round += 1) {
    /** @type {number[][]} */
    const sample = []
    /** @type {number[]} */
    const target = []
    for (let k = 0; k < train.length; k += 1) {
      const pick = Math.floor(random() * train.length)
      sample.push(design[pick])
      target.push(y[pick])
    }
    for (const entry of betasOf(nnls(sample, target).x)) draws[entry.c].push(entry.beta)
  }
  if (resamples < 1 || draws[0].length < 0.8 * resamples) return listOnly('estimate unstable under resampling', { errors })

  const tail = (1 - confidence) / 2
  /** @type {NonNullable<MeterReport['multipliers']>} */
  const multipliers = {}
  /** @type {NonNullable<MeterReport['ofInput']>} */
  const ofInput = {}
  let worst = { relative: 0, name: '' }
  CLASSES.forEach((name, c) => {
    if (c === 0 || !present[c] || !gated[c]) return
    const sorted = [...draws[c]].sort((p, q) => p - q)
    const estimate = beta[c] / (scale * listMult[c])
    const lo = quantile(sorted, tail) / (scale * listMult[c])
    const hi = quantile(sorted, 1 - tail) / (scale * listMult[c])
    multipliers[/** @type {Exclude<ClassName, 'input'>} */ (name)] = { estimate, lo, hi }
    ofInput[/** @type {Exclude<ClassName, 'input'>} */ (name)] = { estimate: beta[c] / scale, lo: lo * listMult[c], hi: hi * listMult[c] }
    const rel = estimate > 0 ? (hi - lo) / 2 / estimate : Number.POSITIVE_INFINITY
    if (rel > worst.relative) worst = { relative: rel, name }
  })
  const common = {
    errors,
    costShare,
    ...(excluded.length ? { excluded } : {}),
    ...(Object.keys(multipliers).length ? { multipliers, ofInput } : {})
  }
  if (!(worst.relative < maxHalfWidth)) {
    const width = Number.isFinite(worst.relative) ? `${Math.round(worst.relative * 100)} %` : 'unbounded'
    return listOnly(`${worst.name || 'a class'} interval too wide (${width} half-width)`, common)
  }
  if (!(relative < (options.maxRelativeResidual ?? METER_MAX_RELATIVE_RESIDUAL))) {
    return listOnly(`residual ${Math.round(relative * 100)} % of the window growth`, common)
  }
  // Hysteresis. The list price stays in force until the meter predicts the held
  // blocks a tenth better, and a meter already in use may lose by a tenth before
  // it hands back; the band between the two thresholds is what stops a plan whose
  // metering sits on the boundary from flapping between the weightings.
  const margin = options.switchMargin ?? METER_SWITCH_MARGIN
  const factor = typeof options.oosFactor === 'number' ? options.oosFactor : options.inUse === true ? margin : 1 / margin
  if (!(errors.meter <= factor * errors.list)) {
    return listOnly(`meter worse out of sample (${shown(errors.meter)} vs ${shown(errors.list)})`, common)
  }

  // Tokens per percent: with y = beta * tokens * p, one percent of the window
  // buys 0.01 / (beta * p) tokens of a class, p the dominant family's input
  // price per token. Only the classes the plan demonstrably weighs.
  /** @type {Map<number, number>} */
  const mass = new Map()
  for (const row of rows) mass.set(row[5], (mass.get(row[5]) ?? 0) + row[3].reduce((/** @type {number} */ sum, /** @type {number} */ v) => sum + v, 0))
  const price = [...mass].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0]
  /** @type {NonNullable<MeterReport['tokensPerPercent']>} */
  const tokensPerPercent = {}
  CLASSES.forEach((name, c) => {
    if (!gated[c] || !present[c] || !(beta[c] > 0)) return
    tokensPerPercent[/** @type {ClassName} */ (name)] = 0.01 / (beta[c] * price)
  })
  return {
    status: 'ready',
    intervals: count,
    needed,
    model: 'meter',
    modelReason: 'meter in use',
    ...common,
    tokensPerPercent,
    inputUsdPerMTok: price * 1_000_000,
    weights,
    scale,
    ratio
  }
}
