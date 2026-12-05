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
/** Unit x position comparisons the exhaustive phase may spend. */
const MAX_REPEAT_UNITS = 150_000_000
/** Positions sampled per unit in the sampled phase. */
const REPEAT_SAMPLE_POINTS = 1_000

const MIN_DISTINCT_CHARS = 4
/** Window a sampled hit is searched with. */
const PROBE = 24
/** Least units tried exhaustively in a very long text. */
const MAX_EXACT_UNITS = 64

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
 * Short texts are walked exactly: every unit at every position. Longer ones try
 * the small units exactly and then a ladder of sizes at stepped positions, so a
 * very long recording cannot take minutes. The run is always searched rather
 * than a window at a fixed position, so a seam is found wherever it starts, and
 * nothing behind a known seam is looked at again.
 * @param {string} text
 * @returns {number}
 */
export function tandemRepeat(text) {
  const scan = text.length > MAX_REPEAT_SCAN ? text.slice(0, MAX_REPEAT_SCAN) : text
  if (new Set(scan).size < MIN_DISTINCT_CHARS) return 0
  const half = scan.length >> 1
  // A short period in a long text is only found exhaustively, so the exact phase
  // shrinks with the text instead of stopping at a fixed unit count.
  const exact = Math.min(half, Math.max(MAX_EXACT_UNITS, Math.floor(MAX_REPEAT_UNITS / Math.max(1, scan.length))))
  /** @type {{ unit: number, at: number }} */
  let best = { unit: 0, at: 0 }
  /** Earlier wins, on the same place the shorter period. */
  const better = (/** @type {typeof best} */ hit) => hit.unit > 0 && (best.unit === 0 || hit.at < best.at || (hit.at === best.at && hit.unit < best.unit))
  for (let unit = MIN_REPEAT_UNIT; unit <= exact; unit += 1) {
    // Nothing in front of a known seam can repeat, so the search may stop there.
    const hit = repeatAt(scan, unit, 1, best.unit > 0 ? best.at : Infinity)
    if (better(hit)) best = hit
  }
  // The whole span was covered exactly, so the ladder below adds nothing.
  if (exact === half) return best.unit
  // Past the budget the units are sampled coarsely: powers of two and their
  // halves and quarters, which is where a real seam unit sits, plus an
  // eighth-of-the-span ladder and the round sizes for the rest. A sampled unit
  // is resolved to the real period, so it only has to sit nearby.
  const stride = Math.max(2, Math.ceil(scan.length / REPEAT_SAMPLE_POINTS))
  /** @type {Set<number>} */
  const units = new Set()
  for (let unit = MIN_REPEAT_UNIT; unit <= Math.min(half, 1_000); unit += 1) units.add(unit)
  for (let power = 1024; power <= half; power *= 2) {
    for (const share of [1, 1.5, 2, 3, 4]) {
      const unit = Math.round(power * share / 4)
      if (unit >= MIN_REPEAT_UNIT && unit <= half) units.add(unit)
    }
  }
  for (let step = 1; step <= 8; step += 1) {
    const unit = Math.round(half * step / 8)
    if (unit > exact && unit <= half) units.add(unit)
  }
  // Round sizes are what a real seam usually has, so they are walked in fine
  // steps while the numbers are small and coarsely after that.
  for (let unit = Math.max(MIN_REPEAT_UNIT, Math.ceil(exact / 10) * 10); unit <= Math.min(half, 4_000); unit += 10) units.add(unit)
  for (let unit = Math.ceil(exact / 100) * 100; unit <= Math.min(half, 40_000); unit += 100) units.add(unit)
  for (let unit = Math.ceil(exact / 1000) * 1000; unit <= half; unit += 1000) units.add(unit)
  /** @type {typeof best} */
  let sampled = { unit: 0, at: 0 }
  for (const unit of units) {
    const hit = repeatAt(scan, unit, stride, sampled.unit > 0 ? sampled.at : Infinity)
    if (better(hit) && (sampled.unit === 0 || hit.at < sampled.at || (hit.at === sampled.at && hit.unit < sampled.unit))) sampled = hit
  }
  if (better(sampled)) best = sampled
  return best.unit
}

/**
 * The first place a period of about `unit` stands twice, before `until`, with
 * how far it runs.
 *
 * A run is a stretch where the character a unit further on is the same; it means
 * a repeat at about that distance.
 * @param {string} scan
 * @param {number} unit
 * @param {number} stride step width, so `stride - 1` positions are skipped
 * @param {number} until the last position of interest, inclusive
 * @returns {{ unit: number, at: number }} the period and its first place; both 0
 *   when nothing was found
 */
function repeatAt(scan, unit, stride, until) {
  // The known place itself still counts: at it a shorter period may win.
  const limit = Math.min(until + 1, scan.length - unit)
  // Inside one run the neighbouring positions start at the same place, so only
  // the first match after a gap is searched; a long uniform stretch would
  // otherwise be searched at every stepped position.
  let fresh = true
  for (let at = 0; at < limit; at += 1) {
    if (scan[at] !== scan[at + unit]) {
      fresh = true
      at += stride - 1
      continue
    }
    if (stride === 1) {
      // In the exact phase the period is known, so it is only verified here.
      if (covers(scan, at, unit)) return { unit, at }
    } else if (fresh) {
      fresh = false
      const hit = refined(scan, at)
      if (hit) return hit
    }
    at += stride - 1
  }
  return { unit: 0, at: 0 }
}

/**
 * Whether two whole copies of `unit` stand at `from`.
 * @param {string} scan
 * @param {number} from
 * @param {number} unit
 * @returns {boolean}
 */
function covers(scan, from, unit) {
  if (from + 2 * unit > scan.length) return false
  const window = scan.slice(from, from + unit)
  // The comparison usually fails on the first character, the set is dearer.
  if (window !== scan.slice(from + unit, from + 2 * unit)) return false
  return new Set(window).size >= MIN_DISTINCT_CHARS
}

/**
 * The real period at a sampled hit, and where the run starts.
 *
 * A strided scan lands anywhere inside a run, so the position is not trusted: the
 * window at the hit is searched for again behind it, and the distance to that
 * second occurrence is the period. Once the start is known the divisors are tried
 * there too, because a ladder unit lands on a multiple as well.
 * @param {string} scan
 * @param {number} near the sampled hit
 * @returns {{ unit: number, at: number } | undefined}
 */
function refined(scan, near) {
  // A window of one character (a uniform stretch) matches everywhere, so it is
  // widened until it carries enough distinct characters to name its place.
  let width = PROBE
  while (width < 400 && new Set(scan.slice(near, near + width)).size < MIN_DISTINCT_CHARS) width *= 2
  const window = scan.slice(near, near + width)
  if (window.length < PROBE) return undefined
  if (new Set(window).size < MIN_DISTINCT_CHARS) return undefined
  const found = scan.indexOf(window, near + MIN_REPEAT_UNIT)
  if (found < 0) return undefined
  // A period repeats at its multiples too and a ladder unit lands on one of them;
  // the base period is the one a reader would name.
  let period = found - near
  let back = near
  while (back > 0 && scan[back - 1] === scan[back - 1 + period]) back -= 1
  for (let divisor = 2; divisor <= 8; divisor += 1) {
    while (period % divisor === 0 && period / divisor >= MIN_REPEAT_UNIT && covers(scan, back, period / divisor)) period /= divisor
  }
  return { unit: period, at: back }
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
