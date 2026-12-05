/**
 * The continuation bench runner.
 *
 * One scenario starts a loopback fake for every member, then streams the same
 * harness request through the real hub adapter, failover pool and protocol
 * parsers once per arm. Nothing is hand-made: the chunks are what the
 * production path emits, and the measurement compares them with the reference
 * answer of the scenario.
 */

import { createHubAdapterClass } from '../hub/adapter.js'
import { validateDescriptor } from '../hub/descriptor.js'
import { staticKeySource } from '../hub/keys.js'
import { FIRST_CHUNK_TIMEOUT_MS, normalizePools } from '../hub/pool.js'
import { createFakeProvider } from './fake.js'
import {
  ARMS, BENCH_MESSAGES, BENCH_TOOLS, HALF_JSON_CUT_POINTS, HALF_JSON_TOOLS, MEMBER_PAIRS, CUT_POINTS, REFERENCE,
  armUsesContinuation, buildScenarios
} from './scenario.js'

class BenchLlmAdapter {}

class BenchLlmError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {any} [options]
   */
  constructor(message, code, options = {}) {
    super(message)
    this.name = 'LlmError'
    this.code = code
    Object.assign(this, options)
  }
}

const Hub = createHubAdapterClass({ LlmAdapter: BenchLlmAdapter, LlmError: BenchLlmError })

/**
 * A fetch that tells each fake how many body bytes the harness has pulled, so
 * a gated cut lands exactly where the scenario names it (see `gateCuts` in
 * fake.js). The wrapper stream has no buffer of its own: a chunk is counted
 * when the reader asks for it, not when it arrives on the socket.
 *
 * @param {ReturnType<typeof createFakeProvider>[]} fakes
 * @param {typeof fetch} [fetchImpl]
 * @returns {typeof fetch}
 */
export function consumptionFetch(fakes, fetchImpl = fetch) {
  return /** @type {typeof fetch} */ (async (url, init) => {
    const response = await fetchImpl(url, init)
    const target = String(url)
    const fake = fakes.find(candidate => target.startsWith(`${candidate.origin}/`))
    const source = response.body
    if (!fake || !source) return response
    const reader = source.getReader()
    const body = new ReadableStream({
      async pull(controller) {
        /** @type {ReadableStreamReadResult<Uint8Array>} */
        let step
        try {
          step = await reader.read()
        } catch (error) {
          controller.error(error)
          return
        }
        if (step.done) {
          controller.close()
          return
        }
        fake.noteConsumed(step.value.byteLength)
        controller.enqueue(step.value)
      },
      cancel(reason) {
        // A reader that gives up must not hold the cut until the gate expires.
        fake.noteConsumed(Number.POSITIVE_INFINITY)
        return reader.cancel(reason)
      }
    }, { highWaterMark: 0 })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  })
}

/**
 * The reference text, duplicated and missing characters of one observed answer.
 *
 * The edit distance treats an inserted character as duplicated (the answer says
 * more than the reference) and a deleted character as missing (the answer
 * stopped early). A substitution counts as one of each. The strings are a few
 * hundred characters, so the quadratic table is cheap.
 *
 * @param {string} observed
 * @param {string} reference
 * @returns {{ duplicated: number, missing: number }}
 */
export function textDistance(observed, reference) {
  const rows = observed.length + 1
  const columns = reference.length + 1
  const table = Array.from({ length: rows }, () => new Int32Array(columns))
  for (let row = 0; row < rows; row += 1) table[row][0] = row
  for (let column = 0; column < columns; column += 1) table[0][column] = column
  for (let row = 1; row < rows; row += 1) {
    for (let column = 1; column < columns; column += 1) {
      const substitution = observed[row - 1] === reference[column - 1] ? 0 : 1
      table[row][column] = Math.min(
        table[row - 1][column] + 1,
        table[row][column - 1] + 1,
        table[row - 1][column - 1] + substitution
      )
    }
  }
  let row = observed.length
  let column = reference.length
  let duplicated = 0
  let missing = 0
  while (row > 0 || column > 0) {
    if (row > 0 && column > 0 && observed[row - 1] === reference[column - 1] && table[row][column] === table[row - 1][column - 1]) {
      row -= 1
      column -= 1
      continue
    }
    if (row > 0 && column > 0 && observed[row - 1] !== reference[column - 1] && table[row][column] === table[row - 1][column - 1] + 1) {
      duplicated += 1
      missing += 1
      row -= 1
      column -= 1
      continue
    }
    if (row > 0 && table[row][column] === table[row - 1][column] + 1) {
      duplicated += 1
      row -= 1
      continue
    }
    missing += 1
    column -= 1
  }
  return { duplicated, missing }
}

/**
 * Structural equality of two JSON values; key order does not matter.
 * @param {any} left
 * @param {any} right
 * @returns {boolean}
 */
export function sameJson(left, right) {
  if (left === right) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => sameJson(value, right[index]))
  }
  if (typeof left !== 'object') return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
}

/**
 * @param {import('./scenario.js').BenchMember} member
 * @param {string} origin
 * @returns {any}
 */
function descriptorOf(member, origin) {
  const env = `${member.id.toUpperCase()}_API_KEY`
  return validateDescriptor({
    id: member.id,
    name: `${member.id} (bench fake)`,
    protocol: member.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-chat',
    baseUrl: `${origin}/v1`,
    auth: member.protocol === 'anthropic'
      ? { type: 'api-key', env, header: 'x-api-key' }
      : { type: 'api-key', env },
    models: [{
      id: member.model,
      name: member.model,
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      input: ['text']
    }]
  })
}

/**
 * A hub over the scenario's fake members, plus a fresh pool and cooldown book.
 * @param {ReturnType<typeof createFakeProvider>[]} fakes
 * @param {boolean} continuation
 * @returns {any}
 */
function buildHub(fakes, continuation) {
  const descriptors = fakes.map(fake => descriptorOf(fake.member, fake.origin))
  /** @type {Record<string, string>} */
  const keys = {}
  for (const fake of fakes) keys[`${fake.member.id.toUpperCase()}_API_KEY`] = 'bench-key'
  const normalized = normalizePools([{ id: 'auto', members: fakes.map(fake => `${fake.member.id}/${fake.member.model}`) }])
  if (normalized.issues.length > 0 || normalized.pools.length === 0) {
    throw new Error(`the bench pool is invalid: ${normalized.issues.join('; ') || 'no pool'}`)
  }
  const hub = new Hub(descriptors, {
    keys: staticKeySource(keys),
    pools: normalized.pools,
    poolContinuation: continuation,
    // The shipped default: a fake never stalls, so a shorter deadline only
    // measured CPU load (a 5 s stall cost a continuation its member).
    firstChunkTimeoutMs: FIRST_CHUNK_TIMEOUT_MS,
    fetchImpl: consumptionFetch(fakes)
  })
  hub.setActiveRoutes(fakes.map(fake => fake.member.id))
  return hub
}

/**
 * The harness request of one run. The objects are copied so a protocol cannot
 * mutate the frozen bench constants.
 * @returns {{ messages: any[], tools: any[] }}
 */
function benchRequest(tools = BENCH_TOOLS) {
  return {
    messages: BENCH_MESSAGES.map(message => ({
      ...message,
      content: /** @type {any[]} */ (message.content).map(block => ({ ...block }))
    })),
    tools: tools.map(tool => ({ ...tool }))
  }
}

/**
 * Stream one arm and keep the chunks or the thrown failure.
 * @param {any} hub
 * @param {ReadonlyArray<any>} [tools]
 * @returns {Promise<{ chunks: any[], error: any }>}
 */
async function collect(hub, tools) {
  const request = benchRequest(tools)
  /** @type {any[]} */
  const chunks = []
  /** @type {any} */
  let error
  try {
    for await (const chunk of hub.stream({
      provider: 'pool',
      model: 'auto',
      messages: request.messages,
      tools: request.tools
    })) {
      chunks.push(chunk)
    }
  } catch (failure) {
    error = failure
  }
  return { chunks, error }
}

/**
 * A fictional plan meter for the bench: 0.5 USD of list price per percent of
 * the window, 3 USD per million input tokens, and the class weights relative to
 * input. No real plan is measured; the numbers only make arms comparable.
 */
export const BENCH_METER = Object.freeze({
  usdPerPercent: 0.5,
  inputUsdPerToken: 3e-6,
  weights: Object.freeze({ cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2, output: 5 })
})
/** The prompt tokens every fake reports for the bench request. */
export const BENCH_PROMPT_TOKENS = 128

/**
 * What one arm's requests cost of the fictional window, from the fakes' request
 * logs: each request is the bench prompt (plus a continuation's partial at four
 * characters a token) at the input weight, and the characters it streamed at the
 * output weight. Every request after the first is the rescue.
 * @param {ReadonlyArray<{ requests: ReadonlyArray<any> }>} logs one entry per member, in pool order
 * @returns {{ requests: number, estimatedShare: number, rescueShare: number }}
 */
export function costOf(logs) {
  const perToken = BENCH_METER.inputUsdPerToken / (BENCH_METER.usdPerPercent * 100)
  const requests = logs.flatMap(entry => entry.requests || [])
  const shares = requests.map(request => {
    const partial = typeof request.partial === 'string' ? Math.ceil(request.partial.length / 4) : 0
    const output = String(request.sentThinking || '').length + String(request.sentText || '').length
    return (BENCH_PROMPT_TOKENS + partial + BENCH_METER.weights.output * output) * perToken
  })
  const total = shares.reduce((sum, value) => sum + value, 0)
  return { requests: requests.length, estimatedShare: total, rescueShare: total - (shares[0] ?? 0) }
}

/**
 * What the half-JSON repair did in one run: regeneration requests the members
 * answered, whether the call the cut fell in reached the harness whole without
 * a continuation (repaired), and whether a regeneration was asked but the call
 * still did not arrive whole (a failure).
 * @param {ReadonlyArray<{ requests: ReadonlyArray<any> }>} logs
 * @param {any[]} chunks
 * @param {import('./scenario.js').BenchScenario} scenario
 */
export function repairOf(logs, chunks, scenario) {
  const requests = logs.flatMap(entry => entry.requests || [])
  const repairRequests = requests.filter(request => request.regeneration).length
  const continued = requests.some(request => request.continuation)
  const cutIndex = scenario.members[0]?.cut?.toolIndex
  const cutName = cutIndex === undefined ? undefined : scenario.reference.toolCalls[cutIndex]?.name
  const whole = chunks.filter(chunk => chunk?.type === 'block-end' && chunk.block?.type === 'tool-call').filter(chunk => {
    try {
      JSON.parse(chunk.block.arguments)
      return true
    } catch {
      return false
    }
  }).map(chunk => chunk.block.name)
  const repairedCalls = cutName !== undefined && whole.includes(cutName) && !continued ? 1 : 0
  return { repairRequests, repairedCalls, repairFailures: repairRequests > 0 && repairedCalls === 0 ? 1 : 0 }
}

/**
 * Measure one run against the scenario's reference answer.
 *
 * @param {{ chunks: any[], error: any }} collected
 * @param {import('./scenario.js').BenchScenario} scenario
 * @returns {any}
 */
export function measure(collected, scenario) {
  const chunks = collected.chunks
  const text = chunks.filter(chunk => chunk?.type === 'text-delta').map(chunk => String(chunk.text ?? '')).join('')
  const reasoning = chunks.filter(chunk => chunk?.type === 'reasoning-delta').map(chunk => String(chunk.text ?? '')).join('')
  const finish = [...chunks].reverse().find(chunk => chunk?.type === 'finish')
  const kind = finish?.reason?.kind
  const completed = !collected.error && (kind === 'stop' || kind === 'tool-calls')
  const distance = textDistance(text, scenario.reference.text)
  const toolStarts = chunks.filter(chunk => chunk?.type === 'block-start' && chunk.blockType === 'tool-call').length
  const toolEnds = chunks.filter(chunk => chunk?.type === 'block-end' && chunk.block?.type === 'tool-call')
  const calls = toolEnds.map(chunk => {
    try {
      return { name: chunk.block.name, arguments: JSON.parse(chunk.block.arguments), valid: true }
    } catch {
      return { name: chunk.block.name, arguments: undefined, valid: false }
    }
  })
  const expected = scenario.reference.toolCalls
  const matched = expected.map(reference => calls.filter(call => call.valid && call.name === reference.name && sameJson(call.arguments, reference.arguments)).length)
  const whole = matched.filter(count => count === 1).length
  const shown = matched.filter(count => count > 0).length
  const duplicates = matched.reduce((sum, count) => sum + Math.max(0, count - 1), 0)
  const invalid = calls.filter(call => !call.valid).length
  const unexpected = calls.filter(call => call.valid && !expected.some(reference => reference.name === call.name && sameJson(call.arguments, reference.arguments))).length
  const half = invalid + Math.max(0, toolStarts - toolEnds.length)
  // A step that ends early on whole tool calls leaves the rest of the reference
  // calls for the next step; that is deferred, not broken, as long as the
  // harness saw no half call.
  const deferred = completed && kind === 'tool-calls' && half === 0
    ? Math.max(0, expected.length - shown)
    : 0
  const tags = scenario.members.map(member => member.id).filter(id => reasoning.includes(`[${id}]`))
  return {
    completed,
    lost: !completed,
    finish: kind ?? (collected.error ? 'throw' : 'none'),
    ...(finish?.reason?.failure ? { finishFailure: { code: finish.reason.failure.code, message: finish.reason.failure.message } } : {}),
    ...(collected.error ? { error: String(collected.error.code || collected.error.name || 'error') } : {}),
    text,
    reasoningShown: reasoning,
    duplicatedChars: distance.duplicated,
    missingChars: distance.missing,
    shownCalls: shown,
    deferredCalls: deferred,
    toolCalls: { expected: expected.length, whole, duplicates, half, unexpected },
    reasoningLeak: tags.length > 1,
    reasoningTags: tags
  }
}

/**
 * The scenario data a report or a reader may keep; no fakes, logs or ports.
 * @param {import('./scenario.js').BenchScenario} scenario
 * @returns {any}
 */
export function publicScenario(scenario) {
  return {
    id: scenario.id,
    cutPoint: scenario.cutPoint,
    pair: [...scenario.pair],
    seed: scenario.seed,
    reference: {
      thinking: scenario.reference.thinking,
      text: scenario.reference.text,
      toolCalls: scenario.reference.toolCalls.map(call => ({ name: call.name, arguments: call.arguments }))
    },
    members: scenario.members.map(member => ({
      id: member.id,
      protocol: member.protocol,
      model: member.model,
      cut: member.cut,
      overlap: member.overlap
    }))
  }
}

/**
 * Run one scenario through every arm on fresh pool state, reusing the same
 * fake servers so all arms see identical wire behaviour.
 *
 * @param {import('./scenario.js').BenchScenario} scenario
 * @param {readonly string[]} [arms]
 * @param {{ keepChunks?: boolean }} [options] `keepChunks` adds `captures`: the chunks and the thrown failure of every arm
 * @returns {Promise<{ scenario: any, logs: Record<string, any[]>, results: Record<string, any>, captures?: Record<string, { chunks: any[], error: any }> }>}
 */
export async function runScenario(scenario, arms = ARMS, options = {}) {
  const fakes = scenario.members.map(member => createFakeProvider(member))
  for (const fake of fakes) {
    await fake.listen()
    fake.gateCuts()
  }
  try {
    /** @type {Record<string, any[]>} */
    const logs = {}
    /** @type {Record<string, any>} */
    const results = {}
    /** @type {Record<string, { chunks: any[], error: any }>} */
    const captures = {}
    for (const arm of arms) {
      for (const fake of fakes) fake.resetLog()
      const hub = buildHub(fakes, armUsesContinuation(arm, scenario.cutPoint))
      const halfJson = HALF_JSON_CUT_POINTS.includes(scenario.cutPoint)
      const collected = await collect(hub, halfJson ? HALF_JSON_TOOLS : BENCH_TOOLS)
      if (options.keepChunks) captures[arm] = collected
      logs[arm] = fakes.map(fake => ({ member: fake.member.id, requests: fake.logSnapshot() }))
      results[arm] = {
        arm,
        continuation: armUsesContinuation(arm, scenario.cutPoint),
        ...measure(collected, scenario),
        ...costOf(logs[arm]),
        ...(halfJson ? repairOf(logs[arm], collected.chunks, scenario) : {})
      }
    }
    return { scenario: publicScenario(scenario), logs, results, ...(options.keepChunks ? { captures } : {}) }
  } finally {
    await Promise.all(fakes.map(fake => fake.close()))
  }
}

/**
 * The seeded matrix, run sequentially so loopback ports and timing never make
 * two runs interact.
 *
 * @param {{
 *   seeds?: number,
 *   cutPoints?: readonly string[],
 *   pairs?: ReadonlyArray<readonly string[]>,
 *   arms?: readonly string[],
 *   onScenario?: (scenario: any, done: number, total: number) => void
 * }} [options]
 * @returns {Promise<Array<{ scenario: any, results: Record<string, any> }>>}
 */
export async function runMatrix(options = {}) {
  const seeds = options.seeds ?? 20
  const cutPoints = options.cutPoints ?? CUT_POINTS
  const pairs = options.pairs ?? MEMBER_PAIRS
  const arms = options.arms ?? ARMS
  const scenarios = buildScenarios({ seeds, cutPoints, pairs })
  /** @type {Array<{ scenario: any, results: Record<string, any> }>} */
  const results = []
  for (const scenario of scenarios) {
    const run = await runScenario(scenario, arms)
    results.push({ scenario: run.scenario, results: run.results })
    options.onScenario?.(run.scenario, results.length, scenarios.length)
  }
  return results
}

/** The reference answer, re-exported for a reporter that only has the run. */
export const BENCH_REFERENCE = REFERENCE
