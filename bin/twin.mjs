#!/usr/bin/env node
/**
 * The twin: what the recorded DSH sessions would have cost under other
 * prompt-cache and context policies.
 *
 *   node bin/twin.mjs [--sessions <dir>] [--since <iso>] [--until <iso>]
 *                     [--weights <file>] [--json]
 *                     [--input-price <usd-per-1m>] [--percent-rate <usd-per-percent>]
 *
 * `--sessions` defaults to `$DSH_HOME/sessions` (or `~/.dsh/sessions`).
 * `--until` is the snapshot time: files and events after it are ignored, and it
 * defaults to the start of the run, so a run does not depend on what is written
 * while it reads.
 * The command only reads: it decodes the zstd frame chain of every session log,
 * replays each Claude request under the eight policies and prints the ranking.
 * `--json` prints the same report as one machine-readable document.
 *
 * Cost is expressed in input-token equivalents, weighted with the API list
 * multipliers (read 0.1, 5-minute write 1.25, 1-hour write 2, output 5, input
 * 1); `--weights` takes a JSON file with those numbers (flat, or under
 * `multipliers`/`classes`), and any single class can be overridden on the
 * command line via the document's shape. The private edition also takes
 * `--weights live`: it reads the two plan files under `$DSH_HOME` (read-only,
 * no lock) and takes the per-class multiples the meter of the anthropic
 * account found; while that meter is not ready and in use the list multipliers
 * apply and the weights line names the reason. A public build has no Claude
 * plan route and rejects the value. A plan share needs both `--input-price`
 * (USD per million
 * input tokens) and `--percent-rate` (USD per percent of the plan window).
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { BUILD_EDITION, isPublicEdition } from '../lib/edition.js'
import { readPlanMeter } from '../lib/plan-rate.js'
import { DEFAULT_WEIGHTS, analyzeTwin, normalizeWeights } from '../lib/twin/simulate.js'
import { collectTraces } from '../lib/twin/trace.js'
import { isEntryPoint } from './entry-point.mjs'

/**
 * The usage text. The live meter weights read the Claude plan meter, so a public
 * build names only a weights file and says why.
 * @param {string} [edition]
 * @returns {string}
 */
export function usageText(edition = BUILD_EDITION) {
  const live = edition !== 'public'
  const weights = live ? '<file|live>' : '<file>'
  const liveNote = live
    ? `; "live" reads the
                        plan files under \$DSH_HOME and takes the anthropic
                        meter's per-class multiples while it is in use
                        (read-only: no lock, nothing written)`
    : ` (a weights file is the
                        only live source in this build: --weights live is a
                        full-edition feature, the Claude plan meter)`
  return `usage: node bin/twin.mjs [--sessions <dir>] [--since <iso>] [--until <iso>] [--weights ${weights}] [--json]
                           [--input-price <usd-per-1m>] [--percent-rate <usd-per-percent>]

  --sessions <dir>      DSH sessions root (default: \$DSH_HOME/sessions or ~/.dsh/sessions)
  --since <iso>         only requests at or after this time (ISO 8601)
  --until <iso>         snapshot time; files and events after it are ignored
                        (default: the start of this run)
  --weights ${weights} JSON weights: input, read, write5m, write1h, output
                        (flat or under "multipliers"/"classes"), plus optional
                        inputPricePerMTok and percentRate${liveNote}
  --input-price <usd>   USD per million input tokens, for the plan share
  --percent-rate <usd>  USD per percent of the plan window, for the plan share
  --json                machine-readable report instead of the table
  --help                this text

Reads the session logs only; no model call, no network, nothing written.`
}

const USAGE = usageText(BUILD_EDITION)

/** A usage mistake: the caller gets the usage text and exit code 2. */
class UsageError extends Error {}

/** The account whose meter a live run follows: the Claude subscription route. */
const LIVE_ACCOUNT = 'anthropic'

/**
 * The sessions root the harness would use.
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [home]
 * @returns {string}
 */
export function defaultSessionsDir(env = process.env, home = homedir()) {
  const root = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : join(home, '.dsh')
  return join(resolve(root), 'sessions')
}

/** "live" selects the meter under DSH_HOME; every other value is a file path. */
const weightsValue = (/** @type {string} */ raw) => (raw === 'live' ? 'live' : resolve(raw))

/**
 * @param {string[]} argv
 * @returns {{ sessions: string, since: number | null, until: number | null, weights: string | null,
 *   json: boolean, inputPrice: number | null, percentRate: number | null, help: boolean }}
 */
export function parseArgs(argv) {
  /** @type {ReturnType<typeof parseArgs>} */
  const options = {
    sessions: defaultSessionsDir(),
    since: null,
    until: null,
    weights: null,
    json: false,
    inputPrice: null,
    percentRate: null,
    help: false
  }
  /** @param {number} index @param {string} flag @returns {string} */
  const value = (index, flag) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} needs a value`)
    return next
  }
  /** @param {unknown} raw @param {string} flag @returns {number} */
  const number = (raw, flag) => {
    const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim())
    if (!Number.isFinite(parsed) || parsed < 0) throw new UsageError(`${flag} needs a non-negative number`)
    return parsed
  }
  /** @param {string} raw @param {string} flag @returns {number} */
  const time = (raw, flag) => {
    const parsed = Date.parse(raw)
    if (!Number.isFinite(parsed)) throw new UsageError(`${flag} needs an ISO 8601 time, got ${JSON.stringify(raw).slice(0, 40)}`)
    return parsed
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--sessions') {
      options.sessions = resolve(value(index, arg))
      index += 1
    } else if (arg.startsWith('--sessions=')) {
      options.sessions = resolve(arg.slice('--sessions='.length))
    } else if (arg === '--since') {
      options.since = time(value(index, arg), arg)
      index += 1
    } else if (arg.startsWith('--since=')) {
      options.since = time(arg.slice('--since='.length), '--since')
    } else if (arg === '--until') {
      options.until = time(value(index, arg), arg)
      index += 1
    } else if (arg.startsWith('--until=')) {
      options.until = time(arg.slice('--until='.length), '--until')
    } else if (arg === '--weights') {
      options.weights = weightsValue(value(index, arg))
      index += 1
    } else if (arg.startsWith('--weights=')) {
      options.weights = weightsValue(arg.slice('--weights='.length))
    } else if (arg === '--input-price') {
      options.inputPrice = number(value(index, arg), arg)
      index += 1
    } else if (arg.startsWith('--input-price=')) {
      options.inputPrice = number(arg.slice('--input-price='.length), '--input-price')
    } else if (arg === '--percent-rate') {
      options.percentRate = number(value(index, arg), arg)
      index += 1
    } else if (arg.startsWith('--percent-rate=')) {
      options.percentRate = number(arg.slice('--percent-rate='.length), '--percent-rate')
    } else {
      throw new UsageError(`unknown argument: ${arg}`)
    }
  }
  return options
}

/**
 * Reads the weights: a JSON file, the API list multipliers, or the live meter
 * under DSH_HOME. Returns the multipliers and the source line the report shows.
 * @param {{ weights: string | null, inputPrice: number | null, percentRate: number | null }} options
 * @returns {Promise<{ weights: ReturnType<typeof normalizeWeights>, source: string }>}
 */
export async function loadWeights(options) {
  /** @type {any} */
  let document = {}
  let source = 'list multipliers'
  if (options.weights === 'live') {
    // The live weights need the Claude plan meter, which a public build has no
    // route for; say that instead of silently pricing the list multipliers.
    if (isPublicEdition(BUILD_EDITION)) throw new UsageError('--weights live is a full-edition feature (the Claude plan meter)')
    let state
    try {
      state = await readPlanMeter({ account: LIVE_ACCOUNT })
    } catch (error) {
      throw new UsageError(`cannot read the live meter: ${error instanceof Error ? error.message : String(error)}`)
    }
    const ready = readyMeter(state)
    if (ready) {
      document = meterWeights(ready.meter)
      source = `live meter (ready, window ${ready.window})`
    } else {
      source = `list multipliers (live meter unavailable: ${liveMeterReason(state)})`
    }
  } else if (options.weights) {
    let text
    try {
      text = await readFile(options.weights, 'utf8')
    } catch (error) {
      throw new UsageError(`cannot read weights file ${options.weights}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      document = JSON.parse(text)
    } catch (error) {
      throw new UsageError(`weights file ${options.weights} is not JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!document || typeof document !== 'object' || Array.isArray(document)) throw new UsageError('weights file must hold a JSON object')
    source = `file ${options.weights}`
  }
  const merged = { ...document }
  if (options.inputPrice !== null) merged.inputPricePerMTok = options.inputPrice
  if (options.percentRate !== null) merged.percentRate = options.percentRate
  try {
    return { weights: normalizeWeights(merged), source }
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

/**
 * The weights a ready meter implies: each class's measured multiple of input,
 * or the API list multiplier where the meter kept the list price. The input
 * class stays the unit of the report.
 * @param {import('../lib/meter.js').MeterReport} meter
 * @returns {ReturnType<typeof normalizeWeights>}
 */
export function meterWeights(meter) {
  const ofInput = meter.ofInput || {}
  /** @param {string} name @param {number} fallback @returns {number} */
  const pick = (name, fallback) => {
    const entry = ofInput[name]
    return entry && Number.isFinite(entry.estimate) && entry.estimate > 0 ? entry.estimate : fallback
  }
  return normalizeWeights({
    input: DEFAULT_WEIGHTS.input,
    read: pick('cacheRead', DEFAULT_WEIGHTS.read),
    write5m: pick('cacheWrite5m', DEFAULT_WEIGHTS.write5m),
    write1h: pick('cacheWrite1h', DEFAULT_WEIGHTS.write1h),
    output: pick('output', DEFAULT_WEIGHTS.output)
  })
}

/**
 * The window a live run follows: the ready meter with the most intervals, ties
 * broken by window name, so two runs on the same files agree.
 * @param {Awaited<ReturnType<typeof readPlanMeter>>} state
 * @returns {{ window: string, meter: import('../lib/meter.js').MeterReport } | null}
 */
export function readyMeter(state) {
  const ready = state.windows.filter(entry => entry.meter.status === 'ready' && entry.meter.model === 'meter')
  if (!ready.length) return null
  ready.sort((a, b) => b.intervals - a.intervals || (a.window < b.window ? -1 : a.window > b.window ? 1 : 0))
  return { window: ready[0].window, meter: ready[0].meter }
}

/**
 * Why the list multipliers apply instead of a live meter: the first missing
 * file, or the reason of the window with the most data.
 * @param {Awaited<ReturnType<typeof readPlanMeter>>} state
 * @returns {string}
 */
export function liveMeterReason(state) {
  const { rates, features } = state.present
  if (!rates && !features) return 'no plan files in DSH_HOME'
  if (!rates) return 'no plan rates file'
  if (!features) return `no plan features file (nothing measured for ${state.account} yet)`
  if (state.windows.length === 0) return `no plan intervals for ${state.account}`
  const byData = [...state.windows].sort((a, b) => b.intervals - a.intervals || (a.window < b.window ? -1 : a.window > b.window ? 1 : 0))
  const first = byData[0]
  const reason = first.meter.status === 'ready'
    ? first.meter.reason || first.meter.modelReason || 'kept on the list price'
    : first.meter.reason || first.meter.modelReason || 'meter learning'
  return `${first.window}: ${reason}`
}

/** @param {number} value */
function shownWeight(value) {
  if (!Number.isFinite(value)) return 'n/a'
  return String(Number(value.toPrecision(4)))
}

/** @param {number} value @param {number} digits */
function fixed(value, digits) {
  if (!Number.isFinite(value)) return 'n/a'
  return value.toFixed(digits)
}

/** @param {number} units */
function millions(units) {
  const value = units / 1_000_000
  return `${fixed(value, 1)}M`
}

/** @param {number} units */
function signedMillions(units) {
  if (!Number.isFinite(units)) return 'n/a'
  const value = units / 1_000_000
  return `${value >= 0 ? '+' : ''}${fixed(value, 1)}M`
}

/** @param {number} share */
function percent(share) {
  if (!Number.isFinite(share)) return 'n/a'
  return `${(share * 100).toFixed(2)}%`
}

/** @param {number} share */
function signedPercent(share) {
  if (!Number.isFinite(share)) return 'n/a'
  return `${share >= 0 ? '+' : ''}${(share * 100).toFixed(2)}%`
}

/** @param {string} text @param {number} width */
function pad(text, width) {
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}

/** @param {number} count @param {string} singular @param {string} [plural] */
function count(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`
}

/**
 * The compact human table.
 * @param {ReturnType<typeof analyzeTwin>} report
 * @param {import('../lib/twin/simulate.js').Weights} [weights]
 * @returns {string}
 */
export function formatReport(report, weights = report.weights) {
  const lines = []
  const stats = report.stats
  lines.push(`twin: ${count(stats.files, 'file')}, ${count(stats.sessions, 'session')}, ${count(report.requests.claude, 'Claude request')}${report.since ? ` from ${report.since}` : ''}${report.until ? `; snapshot ${report.until}` : ''}`)
  lines.push(`      weights: ${report.weightsSource ?? 'list multipliers'}`)
  lines.push(`      multipliers: input ${shownWeight(weights.input)}, read ${shownWeight(weights.read)}, write5m ${shownWeight(weights.write5m)}, write1h ${shownWeight(weights.write1h)}, output ${shownWeight(weights.output)} (unit: input-token equivalents)`)
  lines.push(`      skipped: ${count(stats.excludedCwd, 'eval cwd session')}, ${count(stats.excludedOrigin, 'eval origin session')}, ${stats.afterUntil} after the snapshot, ${stats.empty} without requests, ${stats.unreadable} unreadable, ${stats.withoutHeader} without a header`)
  lines.push(`      background calls: ${stats.backgroundWithUsage} with usage, ${stats.backgroundWithoutUsage} without usage (only calls with usage can be replayed)`)
  if (stats.duplicateMessages > 0) lines.push(`      duplicate message ids dropped: ${stats.duplicateMessages} (${stats.duplicatePromptTokens} prompt tokens)`)
  if (stats.unparsable > 0 || stats.truncated > 0 || stats.skippedFrames > 0) {
    lines.push(`      decoder: ${count(stats.unparsable, 'unparsable line')}, ${count(stats.truncated, 'truncated log')}, ${count(stats.skippedFrames, 'skipped frame')}`)
  }
  if (report.requests.claude === 0) {
    lines.push('twin: no Claude requests in this window; nothing to replay')
    return lines.join('\n')
  }
  const calibration = report.calibration
  const overall = calibration.overall
  const holdout = calibration.holdout
  const limits = `limit ±${percent(calibration.limit)}`
  const holdoutText = holdout === null
    ? 'holdout: no request in the holdout half'
    : `holdout${calibration.gatedBy === 'holdout' ? ' (gates)' : ''} reads ${signedPercent(holdout.readError)}, writes ${signedPercent(holdout.writeError)}`
  lines.push(`calibration: ${holdoutText}`)
  lines.push(`             overall reads ${signedPercent(overall.readError)}, writes ${signedPercent(overall.writeError)} (${limits}) -> ${calibration.calibrated ? 'calibrated' : 'NOT calibrated, no recommendation'}`)
  lines.push('attribution (P0):')
  for (const row of report.attribution.byOrigin) {
    lines.push(`  ${pad(row.origin, 9)} ${pad(count(row.requests, 'request'), 14)} read ${pad(signedPercent(row.readError), 8)} (sim ${millions(row.simulatedReadTokens)} / actual ${millions(row.actualReadTokens)})  write ${pad(signedPercent(row.writeError), 8)} (sim ${millions(row.simulatedWriteTokens)} / actual ${millions(row.actualWriteTokens)})`)
  }
  lines.push(`  modeled: static prefix ${millions(report.attribution.modeled.prefixReadTokens)} reads, compaction retention ${millions(report.attribution.modeled.retainedReadTokens)} reads`)
  lines.push(`  residual: reads ${signedMillions(report.attribution.residual.readTokens)} (${signedPercent(report.attribution.residual.readError)}), writes ${signedMillions(report.attribution.residual.writeTokens)} (${signedPercent(report.attribution.residual.writeError)})`)
  const compaction = report.compaction
  lines.push(`compaction: ${compaction.tokens} prompt tokens after ${count(compaction.samples, 'measured compaction')} (${compaction.source}); retained ${percent(compaction.retainedShare)} (${count(compaction.retainedSamples, 'sample')}); summary output ${compaction.summaryOutput} tokens (${count(compaction.summarySamples, 'sample')}); summary read ${percent(compaction.summaryReadShare)} (${count(compaction.summaryReadSamples, 'sample')})`)
  const sensitivity = report.sensitivity
  lines.push(`sensitivity: summary read ${percent(sensitivity.summaryRead.measured)}; P4a at 0/1 ${signedPercent(sensitivity.summaryRead.at0.P4a.deltaShare)}/${signedPercent(sensitivity.summaryRead.at1.P4a.deltaShare)}, P4b at 0/1 ${signedPercent(sensitivity.summaryRead.at0.P4b.deltaShare)}/${signedPercent(sensitivity.summaryRead.at1.P4b.deltaShare)}`)
  lines.push(`             retained ${percent(sensitivity.retainedShare.measured)}; P0 reads at 0/1 ${signedPercent(sensitivity.retainedShare.at0.readError)}/${signedPercent(sensitivity.retainedShare.at1.readError)}, writes at 0/1 ${signedPercent(sensitivity.retainedShare.at0.writeError)}/${signedPercent(sensitivity.retainedShare.at1.writeError)}`)
  lines.push('')
  const showPlan = report.policies.some(entry => entry.planPercent !== null)
  const head = `${pad('policy', 7)}${pad('label', 24)}${pad('cost', 11)}${pad('delta', 11)}${pad('learn', 9)}${pad('holdout', 9)}${pad('compactions', 13)}${pad('summary', 10)}${showPlan ? 'plan share' : ''}`.trimEnd()
  lines.push(head)
  for (const entry of report.policies) {
    const suffix = entry.upperBound ? ' (bound)' : entry.proxy ? ' (proxy)' : entry.lowerBound ? ' (lower)' : ''
    const label = `${entry.label}${suffix}`
    const row = `${pad(entry.id, 7)}${pad(label, 24)}${pad(millions(entry.costUnits), 11)}${pad(signedMillions(entry.deltaUnits), 11)}${pad(signedPercent(entry.learn.deltaShare), 9)}${pad(signedPercent(entry.holdout.deltaShare), 9)}${pad(String(entry.compactions), 13)}${pad(millions(entry.summaryUnits), 10)}${showPlan ? `${entry.planPercent === null ? 'n/a' : `${entry.planPercent >= 0 ? '+' : ''}${entry.planPercent.toFixed(2)}%`}` : ''}`
    lines.push(row.trimEnd())
  }
  const ranked = report.ranking.map(id => {
    const entry = report.policies.find(candidate => candidate.id === id)
    if (!entry) return id
    const halves = `learn ${signedPercent(entry.learn.deltaShare)}, holdout ${signedPercent(entry.holdout.deltaShare)}`
    return entry.compactions > 0
      ? `${id} (${halves}, ${count(entry.compactions, 'compaction')}, ${millions(entry.summaryUnits)} summary)`
      : `${id} (${halves})`
  }).join(', ')
  lines.push(`ranking: ${ranked}`)
  lines.push('')
  lines.push('per week (share vs P0):')
  const header = [pad('week', 11), ...report.policies.map(entry => pad(entry.id, 9))].join('')
  lines.push(header.trimEnd())
  for (const week of report.weeks) {
    const cells = report.policies.map(entry => {
      const bucket = entry.byWeek.find(item => item.week === week)
      return pad(bucket ? signedPercent(bucket.deltaShare) : 'n/a', 9)
    })
    lines.push(`${pad(week, 11)}${cells.join('')}`.trimEnd())
  }
  lines.push('')
  const p1 = report.policies.find(entry => entry.id === 'P1')
  if (p1 && p1.identicalTo === 'P0') lines.push('P1 = P0 on this data: the background calls with usage write no cache tokens (see notes)')
  const p3 = report.policies.find(entry => entry.id === 'P3')
  if (p3 && p3.inert) lines.push('P3: inert on this data')
  const tool = report.toolPolicy
  if (tool) {
    lines.push(`tool policy: P5 span ${signedPercent(tool.span.deltaShare[0])} (P5b, lower) to ${signedPercent(tool.span.deltaShare[1])} (P5, upper) overall; holdout ${signedPercent(tool.span.holdout[0])} to ${signedPercent(tool.span.holdout[1])}; not recommended: ${tool.reason}`)
  }
  if (report.recommendation) {
    const best = report.recommendation
    lines.push(`least cost: ${best.policy} ${best.label}, learn ${signedPercent(best.learn.deltaShare)}, holdout ${signedPercent(best.holdout.deltaShare)} (recommended, holdout gate)`)
  } else {
    lines.push(`least cost: not reported, ${report.recommendationReason ?? 'no recommendation'}`)
  }
  return lines.join('\n')
}

/**
 * @param {{ out: (line: string) => void, err: (line: string) => void }} io
 * @param {string[]} argv
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, io = { out: console.log, err: console.error }) {
  const startedAt = Date.now()
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    io.err(`twin: ${error instanceof Error ? error.message : String(error)}`)
    io.err(USAGE)
    return 2
  }
  if (options.help) {
    io.out(USAGE)
    return 0
  }
  const until = options.until ?? startedAt
  let weights
  let source = 'list multipliers'
  try {
    ({ weights, source } = await loadWeights(options))
  } catch (error) {
    io.err(`twin: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  let collected
  try {
    collected = await collectTraces(options.sessions, { since: options.since, until })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.err(`twin: cannot read session logs under ${options.sessions}: ${message}`)
    return 2
  }
  const report = analyzeTwin({
    sessions: collected.sessions,
    stats: collected.stats,
    weights,
    sessionsDir: options.sessions,
    since: options.since,
    until,
    generatedAt: startedAt
  })
  report.weightsSource = source
  if (options.json) io.out(JSON.stringify(report, null, 2))
  else io.out(formatReport(report, weights))
  return 0
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error) => {
    console.error(`twin: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    process.exitCode = 1
  })
}
