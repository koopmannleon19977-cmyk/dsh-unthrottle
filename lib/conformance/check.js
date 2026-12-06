/**
 * The continuation contract as code: the invariants a client stream has to keep
 * when the router continues a turn after a cut, the report that lists them and
 * the self run that applies them to the shipped bench.
 *
 * `evaluateStream` works on the harness chunk stream (`text-delta`,
 * `reasoning-delta`, `block-start`, `block-end`, `usage`, `finish`). With a
 * reference answer it measures the stream against it; without one it judges
 * only what the stream shows by itself, and an invariant it cannot judge is
 * reported as skipped instead of passing. Nothing here keeps answer text: a
 * verdict carries counts and the id of the run it came from.
 */

import { BENCH_PROMPT_TOKENS, runScenario, sameJson, textDistance } from '../bench/run.js'
import { ARMS, CUT_POINTS, MEMBER_PAIRS, buildScenarios } from '../bench/scenario.js'

/** The report format version; a consumer can reject a newer document. */
export const REPORT_VERSION = 1

/** Seeds per cut point and member pair of the self run. */
export const DEFAULT_SEEDS = 5

/** The invariants in report order. */
export const INVARIANTS = Object.freeze([
  Object.freeze({ id: 'valid-stream', title: 'one valid client stream' }),
  Object.freeze({ id: 'no-duplicate', title: 'no duplicated visible characters' }),
  Object.freeze({ id: 'no-missing', title: 'no missing characters' }),
  Object.freeze({ id: 'whole-tool-calls', title: 'no half tool call' }),
  Object.freeze({ id: 'no-reasoning-leak', title: 'no reasoning leak' }),
  Object.freeze({ id: 'serving-usage', title: 'usage from the serving member' })
])

/** Shortest repeated unit that counts as a duplicated seam when no reference exists. */
export const MIN_REPEAT_UNIT = 16
const MAX_REPEAT_SCAN = 200_000

const MIN_DISTINCT_CHARS = 4

// Three rolling hashes over the scan answer "do these two stretches agree" in
// constant time: a wrapping 32-bit one that rejects almost every pair at the
// price of two multiplications, and two prime-modulus ones that confirm. The
// moduli stay below 2^26, so a product of two residues is exact in a double.
// A hash is only a shortcut: equal stretches always hash equal, and a hit is
// checked by comparing the characters before it is returned.
const BASE_WRAP = 0x01000193
const MOD_A = 67_108_859
const MOD_B = 33_554_393
const BASE_A = 40_503_391
const BASE_B = 15_485_863

/**
 * The length of a unit that repeats back to back in the text, or 0. A run of one
 * or two characters (a rule line, a table border) is no duplicated seam, so a
 * unit needs a few distinct characters. A heuristic for streams without a
 * reference answer.
 *
 * What counts is two full copies side by side: a period repeats inside a longer
 * one, and only half of a long period may repeat, so neither the first hit nor
 * the longest one is the seam on its own. The earliest place wins, because a
 * seam is a place and not a size; at that place the shortest period wins,
 * because it is the unit a reader would name. A window of one or two distinct
 * characters is no seam.
 *
 * Every unit is judged, whatever the length of the text (up to the scan cap), in
 * about n log n steps. A square of period `unit` starting at `at` holds exactly
 * one multiple of `unit` in its first copy, so only those anchors are looked at:
 * how far the text agrees with itself `unit` further on, forwards and backwards
 * from the anchor, says whether a square sits around it and where its run
 * starts. Those distances come from hashes, so a long uniform stretch costs a
 * handful of steps per unit and not one comparison per position, and an anchor
 * inside a run already seen is skipped. Nothing behind a known seam is looked at
 * again.
 * @param {string} text
 * @returns {number}
 */
export function tandemRepeat(text) {
  const scan = text.length > MAX_REPEAT_SCAN ? text.slice(0, MAX_REPEAT_SCAN) : text
  const size = scan.length
  const half = size >> 1
  if (half < MIN_REPEAT_UNIT || new Set(scan).size < MIN_DISTINCT_CHARS) return 0
  const hashes = agreement(scan)
  const varied = variedFrom(scan)
  let bestAt = Infinity
  let bestUnit = 0
  for (let unit = MIN_REPEAT_UNIT; unit <= half; unit += 1) {
    // A square at or before the known place has its anchor less than a unit past it.
    const last = Math.min(bestAt + unit - 1, size - unit - 1)
    for (let anchor = 0; anchor <= last;) {
      if (scan.charCodeAt(anchor) !== scan.charCodeAt(anchor + unit)) {
        anchor += unit
        continue
      }
      // A square at this anchor starts less than a unit back and its first copy
      // holds enough distinct characters, so the stretch around the anchor has
      // to hold them too; a long uniform stretch fails here without a hash.
      if (varied[Math.max(0, anchor - unit + 1)] > anchor + unit) {
        anchor += unit
        continue
      }
      // A square needs the run to reach half a unit on one side of the anchor at
      // least, which two comparisons tell; most runs end sooner.
      if (!reaches(scan, hashes.sure, anchor, unit, true) && !reaches(scan, hashes.sure, anchor, unit, false)) {
        anchor += unit
        continue
      }
      const ahead = longest(size - unit - anchor, hashes, anchor, unit, true)
      // The run starts less than a unit behind its first anchor, so that is as
      // far back as it is followed.
      const behind = longest(Math.min(unit - 1, anchor), hashes, anchor, unit, false)
      const at = anchor - behind
      // Every window of one period of a run has the same characters, so the one
      // at its start speaks for the run.
      if (ahead + behind >= unit && at < bestAt && at + unit >= varied[at] && twice(scan, at, unit)) {
        bestAt = at
        bestUnit = unit
      }
      // The rest of this run offers no earlier start and no square.
      anchor += Math.ceil(ahead / unit) * unit
    }
  }
  return bestUnit
}

/**
 * Two functions that tell whether `length` characters from two places agree.
 * `quick` is cheap and may say yes wrongly; `sure` is the whole check, and both
 * say no for stretches that differ.
 * @typedef {(first: number, second: number, length: number) => boolean} Agree
 * @param {string} scan
 * @returns {{ quick: Agree, sure: Agree }}
 */
function agreement(scan) {
  const size = scan.length
  const sumW = new Int32Array(size + 1)
  const powW = new Int32Array(size + 1)
  const sumA = new Int32Array(size + 1)
  const sumB = new Int32Array(size + 1)
  const powA = new Int32Array(size + 1)
  const powB = new Int32Array(size + 1)
  powW[0] = 1
  powA[0] = 1
  powB[0] = 1
  for (let index = 0; index < size; index += 1) {
    const code = scan.charCodeAt(index)
    sumW[index + 1] = (Math.imul(sumW[index], BASE_WRAP) + code) | 0
    powW[index + 1] = Math.imul(powW[index], BASE_WRAP)
    sumA[index + 1] = (sumA[index] * BASE_A + code) % MOD_A
    sumB[index + 1] = (sumB[index] * BASE_B + code) % MOD_B
    powA[index + 1] = (powA[index] * BASE_A) % MOD_A
    powB[index + 1] = (powB[index] * BASE_B) % MOD_B
  }
  /** @type {Agree} */
  const quick = (first, second, length) => {
    const w = powW[length]
    return ((sumW[first + length] - Math.imul(sumW[first], w)) | 0) === ((sumW[second + length] - Math.imul(sumW[second], w)) | 0)
  }
  /** @type {Agree} */
  const sure = (first, second, length) => {
    if (!quick(first, second, length)) return false
    const a = (sumA[first + length] - (sumA[first] * powA[length]) % MOD_A + MOD_A) % MOD_A
    const b = (sumA[second + length] - (sumA[second] * powA[length]) % MOD_A + MOD_A) % MOD_A
    if (a !== b) return false
    const c = (sumB[first + length] - (sumB[first] * powB[length]) % MOD_B + MOD_B) % MOD_B
    const d = (sumB[second + length] - (sumB[second] * powB[length]) % MOD_B + MOD_B) % MOD_B
    return c === d
  }
  return { quick, sure }
}

/**
 * Whether the text agrees with itself `unit` further on for half a unit from the
 * anchor, forwards or backwards.
 * @param {string} scan
 * @param {Agree} same
 * @param {number} anchor
 * @param {number} unit
 * @param {boolean} forwards
 * @returns {boolean}
 */
function reaches(scan, same, anchor, unit, forwards) {
  const need = (unit + 1) >> 1
  const from = forwards ? anchor : anchor - need
  if (from < 0 || from + unit + need > scan.length) return false
  // The far end fails first in most texts and costs one comparison.
  const edge = forwards ? from + need - 1 : from
  return scan.charCodeAt(edge) === scan.charCodeAt(edge + unit) && same(from, from + unit, need)
}

/**
 * How far, up to `cap` characters, the text agrees with itself `unit` further on,
 * from the anchor forwards or ending at it backwards. Agreement over a length
 * holds when it holds over every shorter one, so the answer is found by doubling
 * and then halving. The search runs on the cheap hash; its answer is confirmed
 * with the whole check and redone with it in the rare case a hash collided.
 * @param {number} cap
 * @param {{ quick: Agree, sure: Agree }} hashes
 * @param {number} anchor
 * @param {number} unit
 * @param {boolean} forwards
 * @returns {number}
 */
function longest(cap, hashes, anchor, unit, forwards) {
  const guess = search(cap, hashes.quick, anchor, unit, forwards)
  return guess === 0 || agrees(hashes.sure, anchor, unit, forwards, guess) ? guess : search(cap, hashes.sure, anchor, unit, forwards)
}

/**
 * @param {Agree} agree
 * @param {number} anchor
 * @param {number} unit
 * @param {boolean} forwards
 * @param {number} length
 * @returns {boolean}
 */
function agrees(agree, anchor, unit, forwards, length) {
  return forwards ? agree(anchor, anchor + unit, length) : agree(anchor - length, anchor + unit - length, length)
}

/**
 * @param {number} cap
 * @param {Agree} agree
 * @param {number} anchor
 * @param {number} unit
 * @param {boolean} forwards
 * @returns {number}
 */
function search(cap, agree, anchor, unit, forwards) {
  let low = 0
  let high = 1
  while (high <= cap && agrees(agree, anchor, unit, forwards, high)) {
    low = high
    high *= 2
  }
  if (high > cap) high = cap + 1
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (agrees(agree, anchor, unit, forwards, middle)) low = middle
    else high = middle
  }
  return low
}

/**
 * Where the shortest window from each place that carries enough distinct
 * characters ends; one past the text when there is none.
 * @param {string} scan
 * @returns {Int32Array}
 */
function variedFrom(scan) {
  const size = scan.length
  const counts = new Uint32Array(65_536)
  const ends = new Int32Array(size)
  let end = 0
  let distinct = 0
  for (let start = 0; start < size; start += 1) {
    while (end < size && distinct < MIN_DISTINCT_CHARS) {
      if (counts[scan.charCodeAt(end)]++ === 0) distinct += 1
      end += 1
    }
    ends[start] = distinct >= MIN_DISTINCT_CHARS ? end : size + 1
    if (--counts[scan.charCodeAt(start)] === 0) distinct -= 1
  }
  return ends
}

/**
 * Whether two whole copies of `unit` stand at `from`.
 * @param {string} scan
 * @param {number} from
 * @param {number} unit
 * @returns {boolean}
 */
function twice(scan, from, unit) {
  return from + 2 * unit <= scan.length && scan.slice(from, from + unit) === scan.slice(from + unit, from + 2 * unit)
}

/**
 * Everything a chunk stream shows, without the answer text being kept anywhere
 * else.
 * @param {any[]} chunks
 */
function readStream(chunks) {
  const facts = {
    malformed: 0,
    text: '',
    reasoning: '',
    starts: 0,
    ends: 0,
    toolStarts: 0,
    /** @type {any[]} */
    toolEnds: [],
    /** @type {any[]} */
    finishes: [],
    /** @type {any[]} */
    usages: [],
    usageAfterFinish: false,
    lastIsFinish: false,
    reasoningAfterVisible: false
  }
  let visible = false
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object' || typeof chunk.type !== 'string') {
      facts.malformed += 1
      continue
    }
    facts.lastIsFinish = chunk.type === 'finish'
    if (chunk.type === 'text-delta') {
      const text = String(chunk.text ?? '')
      if (text) {
        facts.text += text
        visible = true
      }
    } else if (chunk.type === 'reasoning-delta') {
      const text = String(chunk.text ?? '')
      if (text) {
        facts.reasoning += text
        if (visible) facts.reasoningAfterVisible = true
      }
    } else if (chunk.type === 'block-start') {
      facts.starts += 1
      if (chunk.blockType === 'tool-call') {
        facts.toolStarts += 1
        visible = true
      } else if (chunk.blockType === 'reasoning' && visible) {
        facts.reasoningAfterVisible = true
      }
    } else if (chunk.type === 'block-end') {
      facts.ends += 1
      if (chunk.block?.type === 'tool-call') facts.toolEnds.push(chunk.block)
    } else if (chunk.type === 'usage') {
      if (facts.finishes.length > 0) facts.usageAfterFinish = true
      facts.usages.push(chunk.usage && typeof chunk.usage === 'object' ? chunk.usage : {})
    } else if (chunk.type === 'finish') {
      facts.finishes.push(chunk.reason && typeof chunk.reason === 'object' ? chunk.reason : {})
    }
  }
  return facts
}

/**
 * @param {any[]} blocks tool-call block ends
 * @returns {Array<{ id: string, name: string, arguments: any, valid: boolean }>}
 */
function parseCalls(blocks) {
  return blocks.map(block => {
    const id = String(block.id ?? '')
    const name = String(block.name ?? '')
    try {
      const value = JSON.parse(String(block.arguments ?? ''))
      return { id, name, arguments: value, valid: value !== null && typeof value === 'object' && !Array.isArray(value) }
    } catch {
      return { id, name, arguments: undefined, valid: false }
    }
  })
}

/**
 * @param {string[]} problems
 * @returns {{ status: 'pass' | 'fail', detail?: string }}
 */
function verdictOf(problems) {
  return problems.length > 0 ? { status: 'fail', detail: problems.join('; ') } : { status: 'pass' }
}

/**
 * @typedef {{ status: 'pass' | 'fail' | 'skipped', detail?: string }} Verdict
 * @typedef {{ text: string, toolCalls?: ReadonlyArray<{ name: string, arguments: any }> }} Reference
 */

/**
 * Judge one client stream against the six invariants.
 *
 * @param {any[]} chunks the chunks the client saw, in order
 * @param {{
 *   error?: any,
 *   reference?: Reference,
 *   reasoningTags?: readonly string[],
 *   expectedUsage?: { inputTokens?: number, outputTokens?: number }
 * }} [options] `error` is a failure that ended the stream; `reasoningTags` are
 *   markers that name one member's reasoning (more than one present is a leak);
 *   `expectedUsage` is what the serving member reported
 * @returns {Record<string, Verdict>}
 */
export function evaluateStream(chunks, options = {}) {
  const facts = readStream(Array.isArray(chunks) ? chunks : [])
  const calls = parseCalls(facts.toolEnds)
  const half = calls.filter(call => !call.valid).length + Math.max(0, facts.toolStarts - facts.toolEnds.length)
  const finish = facts.finishes.at(-1)
  const reference = options.reference
  const expected = reference?.toolCalls ?? []
  const distance = reference ? textDistance(facts.text, reference.text) : undefined
  const matched = reference
    ? expected.map(call => calls.filter(seen => seen.valid && seen.name === call.name && sameJson(seen.arguments, call.arguments)).length)
    : []

  /** @type {string[]} */
  const stream = []
  if (options.error) stream.push(`the stream threw ${String(options.error.code || options.error.name || 'an error')}`)
  if (facts.malformed > 0) stream.push(`${facts.malformed} chunk(s) without a type`)
  if (facts.finishes.length !== 1) stream.push(`${facts.finishes.length} finish chunks, expected 1`)
  else if (!facts.lastIsFinish) stream.push('chunks after the finish')
  if (finish?.kind === 'error') stream.push(`the finish is an error (${String(finish.failure?.code || 'no code')})`)
  if (facts.starts > facts.ends) stream.push(`${facts.starts - facts.ends} block(s) never closed`)

  /** @type {string[]} */
  const duplicate = []
  if (reference && distance) {
    if (distance.duplicated > 0) duplicate.push(`${distance.duplicated} duplicated character(s)`)
    const repeated = matched.reduce((sum, count) => sum + Math.max(0, count - 1), 0)
    if (repeated > 0) duplicate.push(`${repeated} tool call(s) shown twice`)
  } else {
    const unit = tandemRepeat(facts.text)
    if (unit > 0) duplicate.push(`a run of ${unit} characters repeats back to back`)
    const ids = calls.map(call => call.id).filter(Boolean)
    if (new Set(ids).size < ids.length) duplicate.push('a tool call id appears twice')
    // A repair or a continuation mints a fresh id, so one call can appear twice
    // under two ids; compare name and arguments as well then.
    const shapes = calls.filter(call => call.valid).map(call => `${call.name}\u0000${JSON.stringify(call.arguments)}`)
    if (new Set(shapes).size < shapes.length) duplicate.push('a tool call with the same arguments appears twice')
  }

  /** @type {Verdict} */
  let missing = { status: 'skipped', detail: 'no reference answer' }
  if (reference && distance) {
    /** @type {string[]} */
    const gaps = []
    if (distance.missing > 0) gaps.push(`${distance.missing} missing character(s)`)
    const absent = matched.filter(count => count === 0).length
    // A step that ends early on whole calls may leave a trailing suffix to the
    // next step, but only that: what was shown must be a prefix of the
    // reference, and a tool-calls finish without any call is a gap.
    const kept = matched.filter(count => count > 0).length
    const prefix = matched.slice(0, kept).every(count => count > 0)
    const deferred = finish?.kind === 'tool-calls' && half === 0 && prefix
    if (absent > 0 && !deferred) gaps.push(`${absent} reference tool call(s) missing`)
    missing = verdictOf(gaps)
  }

  /** @type {string[]} */
  const leaks = []
  if (facts.reasoningAfterVisible) leaks.push('reasoning arrived after visible output')
  const present = (options.reasoningTags ?? []).filter(tag => facts.reasoning.includes(tag))
  if (present.length > 1) leaks.push(`reasoning of ${present.length} members reached the client`)

  /** @type {Verdict} */
  let usage
  if (facts.usages.length === 0) {
    usage = { status: 'skipped', detail: 'no usage chunk' }
  } else {
    /** @type {string[]} */
    const problems = []
    if (facts.usages.length > 1) problems.push(`${facts.usages.length} usage chunks, expected 1`)
    if (facts.usageAfterFinish) problems.push('usage after the finish')
    const served = options.expectedUsage
    const last = facts.usages.at(-1)
    if (served && last) {
      for (const key of /** @type {const} */ (['inputTokens', 'outputTokens'])) {
        if (typeof served[key] === 'number' && last[key] !== served[key]) problems.push(`${key} ${String(last[key])} differs from the serving member's ${served[key]}`)
      }
    }
    usage = verdictOf(problems)
  }

  return {
    'valid-stream': verdictOf(stream),
    'no-duplicate': verdictOf(duplicate),
    'no-missing': missing,
    'whole-tool-calls': verdictOf(half > 0 ? [`${half} half tool call(s)`] : []),
    'no-reasoning-leak': verdictOf(leaks),
    'serving-usage': usage
  }
}

/**
 * The JSON report: `{ version, target, seeds, cutPoints, invariants, passed }`.
 * An invariant is `skipped` when no run could judge it; the report passes when
 * no invariant failed and at least one run was judged.
 *
 * @param {{
 *   target: string,
 *   seeds?: number | null,
 *   cutPoints: readonly string[],
 *   runs: ReadonlyArray<{ cutPoint: string, label: string, verdict: Record<string, Verdict> }>
 * }} input
 * @returns {{
 *   version: number,
 *   target: string,
 *   seeds: number | null,
 *   cutPoints: Array<{ name: string, runs: number, failed: number }>,
 *   invariants: Record<string, { status: 'pass' | 'fail' | 'skipped', runs: number, failed: number, example?: { run: string, detail: string } }>,
 *   passed: boolean
 * }}
 */
export function buildConformanceReport(input) {
  /** @type {Record<string, { status: 'pass' | 'fail' | 'skipped', runs: number, failed: number, example?: { run: string, detail: string } }>} */
  const invariants = {}
  for (const { id } of INVARIANTS) invariants[id] = { status: 'skipped', runs: 0, failed: 0 }
  const rows = new Map(input.cutPoints.map(name => [name, { name, runs: 0, failed: 0 }]))
  for (const run of input.runs) {
    let row = rows.get(run.cutPoint)
    if (!row) {
      row = { name: run.cutPoint, runs: 0, failed: 0 }
      rows.set(run.cutPoint, row)
    }
    row.runs += 1
    let failedRun = false
    for (const { id } of INVARIANTS) {
      const verdict = run.verdict[id]
      if (!verdict || verdict.status === 'skipped') continue
      const entry = invariants[id]
      entry.runs += 1
      if (verdict.status === 'fail') {
        entry.failed += 1
        failedRun = true
        entry.example ??= { run: run.label, detail: verdict.detail ?? '' }
      }
    }
    if (failedRun) row.failed += 1
  }
  for (const entry of Object.values(invariants)) {
    entry.status = entry.failed > 0 ? 'fail' : entry.runs > 0 ? 'pass' : 'skipped'
  }
  return {
    version: REPORT_VERSION,
    target: input.target,
    seeds: input.seeds ?? null,
    cutPoints: [...rows.values()],
    invariants,
    passed: input.runs.length > 0 && Object.values(invariants).every(entry => entry.status !== 'fail')
  }
}

/**
 * The report of one recorded client stream.
 * @param {any[]} chunks
 * @param {string} label name of the recording, kept as the report target
 * @returns {ReturnType<typeof buildConformanceReport>}
 */
export function checkRecording(chunks, label) {
  return buildConformanceReport({
    target: `check:${label}`,
    cutPoints: ['recorded'],
    runs: [{ cutPoint: 'recorded', label, verdict: evaluateStream(chunks) }]
  })
}

/**
 * Parse a recorded chunk stream: one JSON object per line, blank lines skipped.
 * The error names the line and never echoes its content, which may be answer text.
 * @param {string} text
 * @returns {any[]}
 */
export function parseJsonl(text) {
  /** @type {any[]} */
  const chunks = []
  const lines = String(text).split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim()) continue
    try {
      chunks.push(JSON.parse(lines[index]))
    } catch {
      throw new SyntaxError(`line ${index + 1} is not JSON`)
    }
  }
  return chunks
}

/**
 * What the serving member of one run reported, from the fakes' request logs: what
 * its logged usage says, else the bench prompt and the characters it streamed.
 * @param {ReadonlyArray<{ requests: ReadonlyArray<any> }>} members in pool order
 * @returns {{ inputTokens: number, outputTokens: number } | undefined}
 */
function servingUsage(members) {
  for (const entry of [...members].reverse()) {
    // The member that answered, or for a salvaged turn the one that was cut
    // after it had already reported usage.
    const served = [...entry.requests].reverse().find(request => request.status === 'finished') ??
      [...entry.requests].reverse().find(request => request.status === 'cut' && request.usage)
    if (!served) continue
    if (served.usage) return { inputTokens: served.usage.inputTokens, outputTokens: served.usage.outputTokens }
    return { inputTokens: BENCH_PROMPT_TOKENS, outputTokens: String(served.thinking).length + String(served.text).length }
  }
  return undefined
}

/**
 * The self run: the shipped bench through every arm, with the invariants judged
 * on the chunks of the unthrottle arm, which is the production path. The other
 * arms only give the numbers a reader compares it with.
 *
 * @param {{
 *   seeds?: number,
 *   cutPoints?: readonly string[],
 *   pairs?: ReadonlyArray<readonly string[]>,
 *   onScenario?: (done: number, total: number) => void
 * }} [options]
 * @returns {Promise<{ report: ReturnType<typeof buildConformanceReport>, arms: Record<string, { runs: number, completed: number }> }>}
 */
export async function runSelf(options = {}) {
  const seeds = options.seeds ?? DEFAULT_SEEDS
  const cutPoints = options.cutPoints ?? CUT_POINTS
  const scenarios = buildScenarios({ seeds, cutPoints, pairs: options.pairs ?? MEMBER_PAIRS })
  /** @type {Record<string, { runs: number, completed: number }>} */
  const arms = {}
  for (const arm of ARMS) arms[arm] = { runs: 0, completed: 0 }
  /** @type {Array<{ cutPoint: string, label: string, verdict: Record<string, Verdict> }>} */
  const runs = []
  for (const scenario of scenarios) {
    const run = await runScenario(scenario, ARMS, { keepChunks: true })
    for (const arm of ARMS) {
      arms[arm].runs += 1
      if (run.results[arm].completed) arms[arm].completed += 1
    }
    const capture = /** @type {{ chunks: any[], error: any }} */ (run.captures?.unthrottle)
    const expectedUsage = servingUsage(run.logs.unthrottle)
    runs.push({
      cutPoint: scenario.cutPoint,
      label: scenario.id,
      verdict: evaluateStream(capture.chunks, {
        error: capture.error,
        reference: scenario.reference,
        reasoningTags: scenario.members.map(member => `[${member.id}]`),
        ...(expectedUsage ? { expectedUsage } : {})
      })
    })
    options.onScenario?.(runs.length, scenarios.length)
  }
  return { report: buildConformanceReport({ target: 'self', seeds, cutPoints, runs }), arms }
}

/**
 * The report as the plain table the command prints.
 * @param {ReturnType<typeof buildConformanceReport>} report
 * @param {Record<string, { runs: number, completed: number }>} [arms] self run only
 * @returns {string}
 */
export function renderText(report, arms) {
  const total = report.cutPoints.reduce((sum, row) => sum + row.runs, 0)
  const lines = [
    `conformance: ${report.target}${report.seeds === null ? '' : `, ${report.seeds} seed(s)`}, ${total} run(s) judged`,
    '',
    'invariant                         runs  failed  status'
  ]
  for (const { id, title } of INVARIANTS) {
    const entry = report.invariants[id]
    lines.push(`${title.padEnd(32)}  ${String(entry.runs).padStart(4)}  ${String(entry.failed).padStart(6)}  ${entry.status}`)
    if (entry.example) lines.push(`  first failure: ${entry.example.run}: ${entry.example.detail}`)
  }
  lines.push('', 'cut point            runs  failed')
  for (const row of report.cutPoints) lines.push(`${row.name.padEnd(18)}  ${String(row.runs).padStart(4)}  ${String(row.failed).padStart(6)}`)
  if (arms) {
    lines.push('', `completed turns: ${Object.entries(arms).map(([arm, count]) => `${arm} ${count.completed}/${count.runs}`).join(', ')}`)
  }
  lines.push('', `result: ${report.passed ? 'PASS' : 'FAIL'}`)
  return lines.join('\n')
}
