/**
 * The seeded continuation bench: one reference answer, the named cut points,
 * the member pairs and the deterministic scenario matrix.
 *
 * A scenario is plain data: which protocols take part, where each fake cuts its
 * socket, how large its SSE chunks are and how much of the visible tail a
 * continuing member repeats at the seam. Nothing here touches the network; the
 * fakes in `fake.js` turn a member into a loopback server and `run.js` streams
 * it through the real hub adapter and pool.
 */

/** The cut points a fake can be told to stop at. Order is the report order. */
export const CUT_POINTS = Object.freeze([
  'before-first-byte',
  'mid-thinking',
  'mid-text',
  'mid-tool-json',
  'after-tool-call',
  'mid-second-tool',
  'two-cuts'
])

/**
 * The half-JSON set: a cut after some frames of the read-only call's JSON, and
 * one inside the second (write) call's JSON. Its own set, so the main matrix and
 * its published numbers stay as they are.
 */
export const HALF_JSON_CUT_POINTS = Object.freeze(['mid-tool-json-deep', 'mid-second-tool-json'])

/** Member pairs across the two wire protocols; `two-cuts` adds a third member. */
export const MEMBER_PAIRS = Object.freeze([
  Object.freeze(['anthropic', 'openai']),
  Object.freeze(['openai', 'anthropic']),
  Object.freeze(['anthropic', 'anthropic']),
  Object.freeze(['openai', 'openai'])
])

/** The three arms every scenario runs through. */
export const ARMS = Object.freeze(['unthrottle', 'plain-failover', 'text-only'])

/**
 * The fixed answer every fake streams. `thinking` is the base text; each member
 * prefixes its own id so a reasoning block of a continuing member is visible as
 * a leak. Text and tool calls are identical on every member, so any member can
 * continue the answer.
 */
export const REFERENCE = Object.freeze({
  thinking: 'I need to check the current heading before I edit anything.',
  text: 'I inspected the notes file and found the stale heading. I will rewrite that heading now and keep the rest of the file unchanged.',
  toolCalls: Object.freeze([
    Object.freeze({ name: 'read_file', arguments: Object.freeze({ path: 'notes.txt' }) }),
    Object.freeze({ name: 'write_file', arguments: Object.freeze({ path: 'notes.txt', content: 'Heading: updated\n' }) })
  ])
})

/**
 * The harness request every scenario sends. The reference tool calls have a
 * matching tool declaration, so the request shaping in the protocols is real.
 */
export const BENCH_MESSAGES = Object.freeze([
  Object.freeze({
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: 'Please fix the stale heading in notes.txt.' })])
  })
])

export const BENCH_TOOLS = Object.freeze([
  Object.freeze({
    name: 'read_file',
    description: 'Read one text file',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({ path: Object.freeze({ type: 'string' }) }),
      required: Object.freeze(['path'])
    })
  }),
  Object.freeze({
    name: 'write_file',
    description: 'Write one text file',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        path: Object.freeze({ type: 'string' }),
        content: Object.freeze({ type: 'string' })
      }),
      required: Object.freeze(['path', 'content'])
    })
  })
])

/** The bench tools with their read-only annotation, for the half-JSON set. */
export const HALF_JSON_TOOLS = Object.freeze(BENCH_TOOLS.map(tool => Object.freeze({
  ...tool,
  annotations: Object.freeze({ readOnlyHint: tool.name === 'read_file' })
})))

/**
 * FNV-1a over the scenario key, then mulberry32. The same key yields the same
 * numbers on every platform, so a seeded run is reproducible.
 * @param {string} text
 * @returns {() => number}
 */
export function seededRandom(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  let state = hash >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * @param {() => number} random
 * @param {number} min inclusive
 * @param {number} max inclusive
 * @returns {number}
 */
function pick(random, min, max) {
  return min + Math.floor(random() * (max - min + 1))
}

/**
 * How much of the visible tail a continuing member repeats before it goes on.
 * `0` continues exactly, the middle band exercises the seam trim, and the long
 * band restarts well inside the visible answer (more than the seam window).
 * @param {() => number} random
 * @returns {number}
 */
function overlapFor(random) {
  const mode = pick(random, 0, 2)
  if (mode === 0) return 0
  if (mode === 1) return pick(random, 12, 40)
  return pick(random, 120, 220)
}

/**
 * The cut configuration of one member. The first member always cuts; with
 * `two-cuts` the second member cuts too and the third finishes.
 * @param {string} cutPoint
 * @param {number} index
 * @param {() => number} random
 * @returns {{ point: string, chars?: number, toolIndex?: number, toolFrames?: number } | null}
 */
function cutFor(cutPoint, index, random) {
  if (cutPoint === 'two-cuts') {
    if (index === 0) return { point: 'mid-text', chars: pick(random, 15, 34) }
    if (index === 1) return { point: 'mid-text', chars: pick(random, 10, 24) }
    return null
  }
  if (index > 0) return null
  if (cutPoint === 'before-first-byte') return { point: 'before-first-byte' }
  if (cutPoint === 'mid-thinking') return { point: 'mid-thinking', chars: pick(random, 6, 18) }
  if (cutPoint === 'mid-text') return { point: 'mid-text', chars: pick(random, 12, 34) }
  if (cutPoint === 'mid-tool-json') return { point: 'mid-tool-json', toolIndex: 0 }
  if (cutPoint === 'after-tool-call') return { point: 'after-tool-call' }
  if (cutPoint === 'mid-second-tool') return { point: 'mid-second-tool', toolIndex: 1 }
  if (cutPoint === 'mid-tool-json-deep') return { point: 'mid-tool-json', toolIndex: 0, toolFrames: pick(random, 1, 6) }
  if (cutPoint === 'mid-second-tool-json') return { point: 'mid-tool-json', toolIndex: 1, toolFrames: pick(random, 1, 6) }
  throw new Error(`unknown cut point ${JSON.stringify(cutPoint)}`)
}

/**
 * Whether a member after the first one receives a continuation (the partial
 * text plus the continue note) rather than the original request. A cut in
 * thinking leaves no text, and a cut before the first byte leaves nothing at
 * all, so those fall back to the original request; the pool still treats the
 * attempt as a continuation for reasoning purposes.
 * @param {string} cutPoint
 * @returns {boolean}
 */
export function hasContinuation(cutPoint) {
  return cutPoint === 'mid-text' || cutPoint === 'mid-tool-json' ||
    cutPoint === 'after-tool-call' || cutPoint === 'mid-second-tool' || cutPoint === 'two-cuts' ||
    HALF_JSON_CUT_POINTS.includes(cutPoint)
}

/**
 * Whether one arm lets the pool continue after a cut. The text-only emulation
 * is the only arm that changes its behaviour per cut point: it can continue a
 * plain text cut, but a cut in thinking or a tool call ends the turn, which is
 * what a gateway without agentic continuation does. `before-first-byte` needs
 * no continuation (nothing was shown), so plain failover serves it.
 * @param {string} arm
 * @param {string} cutPoint
 * @returns {boolean}
 */
export function armUsesContinuation(arm, cutPoint) {
  if (arm === 'unthrottle') return true
  if (arm === 'plain-failover') return false
  if (arm === 'text-only') return cutPoint === 'mid-text' || cutPoint === 'two-cuts'
  throw new Error(`unknown arm ${JSON.stringify(arm)}`)
}

/**
 * @typedef {object} BenchMember
 * @property {string} id route id of the fake, also its thinking tag
 * @property {'anthropic'|'openai'} protocol
 * @property {string} model
 * @property {string} thinking full thinking text, tagged with the id
 * @property {{ text: string, toolCalls: ReadonlyArray<{ name: string, arguments: any }> }} reference
 * @property {{ point: string, chars?: number, toolIndex?: number, toolFrames?: number } | null} cut
 * @property {number} overlap characters of the visible tail the member repeats
 * @property {number} chunk text chunk size
 * @property {number} thinkingChunk thinking chunk size
 * @property {number} toolChunk tool-call JSON chunk size
 */

/**
 * @typedef {object} BenchScenario
 * @property {string} id
 * @property {string} cutPoint
 * @property {string[]} pair
 * @property {number} seed
 * @property {{ thinking: string, text: string, toolCalls: ReadonlyArray<{ name: string, arguments: any }> }} reference
 * @property {BenchMember[]} members
 */

/**
 * Build one scenario. Every value derived from the seed comes from `seededRandom`
 * keyed by the scenario name, so the same arguments always give the same data.
 *
 * @param {string} cutPoint
 * @param {readonly string[]} pair
 * @param {number} seed
 * @param {{ cuts?: Array<object|null>, overlaps?: number[], chunks?: number[] }} [overrides]
 * @returns {BenchScenario}
 */
export function scenarioFor(cutPoint, pair, seed, overrides = {}) {
  if (!CUT_POINTS.includes(cutPoint) && !HALF_JSON_CUT_POINTS.includes(cutPoint)) throw new Error(`unknown cut point ${JSON.stringify(cutPoint)}`)
  const protocols = /** @type {Array<'anthropic'|'openai'>} */ (
    cutPoint === 'two-cuts' ? [pair[0], pair[1], pair[0]] : [pair[0], pair[1]]
  )
  const ids = ['alpha', 'beta', 'gamma']
  const base = `${cutPoint}|${pair.join('>')}|${seed}`
  const random = seededRandom(base)
  /** @type {BenchMember[]} */
  const members = protocols.map((protocol, index) => {
    const id = ids[index]
    const cut = overrides.cuts?.[index] !== undefined ? overrides.cuts[index] : cutFor(cutPoint, index, random)
    const continuation = index > 0 && hasContinuation(cutPoint)
    const overlap = overrides.overlaps?.[index] !== undefined
      ? overrides.overlaps[index]
      : continuation ? overlapFor(random) : 0
    return {
      id,
      protocol,
      model: 'ref-model',
      thinking: `[${id}] ${REFERENCE.thinking}`,
      reference: { text: REFERENCE.text, toolCalls: REFERENCE.toolCalls },
      cut,
      overlap,
      chunk: overrides.chunks?.[index] ?? pick(random, 3, 9),
      thinkingChunk: pick(random, 3, 8),
      toolChunk: pick(random, 4, 8)
    }
  })
  return {
    id: `${base}`,
    cutPoint,
    pair: [...pair],
    seed,
    reference: { thinking: REFERENCE.thinking, text: REFERENCE.text, toolCalls: REFERENCE.toolCalls },
    members
  }
}

/**
 * The full seeded matrix, in report order: cut point, member pair, seed.
 * @param {{ seeds?: number, cutPoints?: readonly string[], pairs?: ReadonlyArray<readonly string[]> }} [options]
 * @returns {BenchScenario[]}
 */
export function buildScenarios(options = {}) {
  const seeds = options.seeds ?? 20
  const cutPoints = options.cutPoints ?? CUT_POINTS
  const pairs = options.pairs ?? MEMBER_PAIRS
  if (!Number.isInteger(seeds) || seeds < 1) throw new Error(`seeds must be a positive integer, got ${JSON.stringify(seeds)}`)
  /** @type {BenchScenario[]} */
  const scenarios = []
  for (const cutPoint of cutPoints) {
    for (const pair of pairs) {
      for (let seed = 0; seed < seeds; seed += 1) scenarios.push(scenarioFor(cutPoint, pair, seed))
    }
  }
  return scenarios
}

/**
 * The readable demo: the first cross-provider pair, cut inside the JSON of a
 * tool call, with an explicit 18-character repeat so the timeline shows both
 * the cut and the seam trim.
 * @returns {BenchScenario}
 */
export function demoScenario() {
  return scenarioFor('mid-tool-json', ['anthropic', 'openai'], 0, { overlaps: [0, 18] })
}
