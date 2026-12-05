#!/usr/bin/env node
/**
 * The continuation conformance command. Thin on purpose: it parses the flags,
 * runs one of three modes and prints the report. The contract it checks is
 * docs/continuation-conformance.md.
 *
 *   node bin/conformance.mjs --self [--seeds N] [--json <file>]
 *   node bin/conformance.mjs --proxy --upstream <url> [--key K] [--model M] [--cut P]
 *   node bin/conformance.mjs --check <stream.jsonl> [--json <file>]
 *
 * Exit codes: 0 every invariant held, 1 an invariant failed or the run broke,
 * 2 a usage error or a recording that cannot be read.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

import { CUT_POINTS } from '../lib/bench/scenario.js'
import { DEFAULT_SEEDS, checkRecording, parseJsonl, renderText, runSelf } from '../lib/conformance/check.js'
import { createCutProxy } from '../lib/conformance/proxy.js'
import { isEntryPoint } from './entry-point.mjs'

/** The cut point of `--proxy` when `--cut` is absent. */
export const DEFAULT_CUT = 'mid-text'

export class UsageError extends Error {}

/**
 * The command help.
 * @returns {string}
 */
export function usageText() {
  return `usage: node bin/conformance.mjs --self [--seeds <n>] [--json <file>]
       node bin/conformance.mjs --proxy --upstream <url> [--key <key>] [--model <id>] [--cut <point>]
       node bin/conformance.mjs --check <stream.jsonl> [--json <file>]

  --self               run the shipped bench through all arms and judge the six
                       invariants on the unthrottle arm (seeds default: ${DEFAULT_SEEDS})
  --proxy              start a loopback proxy that forwards to --upstream and cuts
                       the stream at --cut; point one pool member at the printed URL
  --check <file>       judge a recorded client stream: one chunk JSON object per line
  --seeds <n>          seeds per cut point and member pair (--self only)
  --upstream <url>     the real provider base URL, remote is fine (--proxy only)
  --key <key>          credential for the upstream; without it the member's own is forwarded
  --model <id>         replace the model id of every request (--proxy only)
  --cut <point>        ${CUT_POINTS.join(' | ')} (default: ${DEFAULT_CUT})
  --json <file>        write the report as JSON (--self and --check)
  --help               this text

Exit 0: every invariant held. Exit 1: an invariant failed. Exit 2: usage.
Loopback only; --self calls no model and no network.`
}

/**
 * @typedef {{
 *   help: boolean,
 *   mode: 'self' | 'proxy' | 'check' | null,
 *   seeds: number,
 *   json: string | null,
 *   upstream: string | null,
 *   key: string | null,
 *   model: string | null,
 *   cut: string,
 *   check: string | null
 * }} Options
 */

/**
 * @param {readonly string[]} argv
 * @returns {Options}
 */
export function parseArgs(argv) {
  /** @type {Options} */
  const options = { help: false, mode: null, seeds: DEFAULT_SEEDS, json: null, upstream: null, key: null, model: null, cut: DEFAULT_CUT, check: null }
  if (argv.includes('--help') || argv.includes('-h')) return { ...options, help: true }
  /** @type {Set<string>} */
  const given = new Set()
  /** @type {string[]} */
  const modes = []
  /** @param {number} index @param {string} flag @returns {string} */
  const value = (index, flag) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} needs a value`)
    return next
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--self' || arg === '--proxy') {
      modes.push(arg)
      continue
    }
    if (!['--check', '--seeds', '--json', '--upstream', '--key', '--model', '--cut'].includes(arg)) {
      throw new UsageError(`unknown argument ${JSON.stringify(String(arg).slice(0, 64))}`)
    }
    const raw = value(index, arg)
    index += 1
    given.add(arg)
    if (arg === '--check') {
      modes.push(arg)
      options.check = resolve(raw)
    } else if (arg === '--seeds') {
      const seeds = Number(raw)
      if (!Number.isInteger(seeds) || seeds < 1) throw new UsageError(`--seeds needs a positive integer, got ${JSON.stringify(raw.slice(0, 32))}`)
      options.seeds = seeds
    } else if (arg === '--json') options.json = resolve(raw)
    else if (arg === '--upstream') options.upstream = raw
    else if (arg === '--key') options.key = raw
    else if (arg === '--model') options.model = raw
    else options.cut = raw
  }
  if (modes.length === 0) throw new UsageError('choose one of --self, --proxy or --check <stream.jsonl>')
  if (modes.length > 1) throw new UsageError(`${modes.join(' and ')} cannot be combined`)
  options.mode = /** @type {'self' | 'proxy' | 'check'} */ (modes[0].slice(2))
  /** @param {string[]} flags @param {string} mode */
  const only = (flags, mode) => {
    for (const flag of flags) if (given.has(flag) && options.mode !== mode) throw new UsageError(`${flag} belongs to --${mode}`)
  }
  only(['--seeds'], 'self')
  only(['--upstream', '--key', '--model', '--cut'], 'proxy')
  if (options.mode === 'proxy' && given.has('--json')) throw new UsageError('--json belongs to --self and --check')
  if (options.mode === 'proxy') {
    if (!options.upstream) throw new UsageError('--proxy needs --upstream <url>')
    let url
    try {
      url = new URL(options.upstream)
    } catch {
      throw new UsageError('--upstream is not a URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UsageError('--upstream must be an http or https URL')
    if (url.username || url.password) throw new UsageError('--upstream must not carry credentials; pass --key')
    if (!CUT_POINTS.includes(options.cut)) throw new UsageError(`--cut needs one of ${CUT_POINTS.join(', ')}`)
  }
  return options
}

/**
 * Run the command.
 * @param {readonly string[]} argv
 * @param {{ log: (...args: any[]) => void, error: (...args: any[]) => void, write?: (...args: any[]) => void }} [io]
 * @param {{
 *   runSelf?: typeof runSelf,
 *   createProxy?: typeof createCutProxy,
 *   waitForStop?: () => Promise<void>
 * }} [deps] injected by tests
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = console, deps = {}) {
  /** @type {Options} */
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    io.error(`conformance: ${error instanceof Error ? error.message : String(error)}`)
    io.error(usageText())
    return 2
  }
  if (options.help) {
    io.log(usageText())
    return 0
  }
  try {
    if (options.mode === 'proxy') return await proxyMode(options, io, deps)
    /** @type {ReturnType<typeof checkRecording>} */
    let report
    /** @type {Record<string, { runs: number, completed: number }> | undefined} */
    let arms
    let printed = 0
    if (options.mode === 'self') {
      const run = await (deps.runSelf ?? runSelf)({
        seeds: options.seeds,
        // A default run is 140 scenarios: say where it is, overwriting the line.
        onScenario: (done, total) => {
          if (!io.write || !process.stdout.isTTY || done - printed < 10) return
          printed = done
          io.write?.(`\rconformance: ${done}/${total} scenarios`)
        }
      })
      report = run.report
      arms = run.arms
    } else {
      const file = /** @type {string} */ (options.check)
      /** @type {any[]} */
      let chunks
      try {
        chunks = parseJsonl(await readFile(file, 'utf8'))
      } catch (error) {
        io.error(`conformance: cannot read ${basename(file)}: ${error instanceof Error ? error.message : String(error)}`)
        return 2
      }
      report = checkRecording(chunks, basename(file))
    }
    if (printed > 0) io.log('')
    io.log(renderText(report, arms))
    if (options.json) {
      // A failed write is a usage error, not a verdict: keep the exit code apart.
      try {
        await writeFile(options.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      } catch (error) {
        io.error(`conformance: cannot write ${basename(options.json)}: ${error instanceof Error ? error.message : String(error)}`)
        return 2
      }
    }
    return report.passed ? 0 : 1
  } catch (error) {
    io.error(`conformance: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

/**
 * Start the cutting proxy, print its URL and keep it until the process is stopped.
 * @param {Options} options
 * @param {{ log: (...args: any[]) => void, error: (...args: any[]) => void }} io
 * @param {{ createProxy?: typeof createCutProxy, waitForStop?: () => Promise<void> }} deps
 * @returns {Promise<number>}
 */
async function proxyMode(options, io, deps) {
  const target = new URL(/** @type {string} */ (options.upstream))
  const proxy = await (deps.createProxy ?? createCutProxy)({
    target: `${target.origin}${target.pathname}`,
    cutPoint: options.cut,
    ...(options.key ? { key: options.key } : {}),
    ...(options.model ? { model: options.model } : {})
  })
  io.log(`conformance proxy: cutting ${options.cut}, forwarding to ${target.origin}${target.pathname}`)
  io.log(`proxy url: ${proxy.url}`)
  io.log('Point one pool member at that URL in place of its base URL (a /v1 path belongs to the upstream and is kept there). Stop with Ctrl+C.')
  await (deps.waitForStop ?? waitForSignal)()
  await proxy.close()
  const { requests, cuts, passthrough } = proxy.stats()
  io.log(`conformance proxy: ${requests} request(s), ${cuts} cut(s), ${passthrough} passed through`)
  return 0
}

/** @returns {Promise<void>} */
function waitForSignal() {
  return new Promise(resolvePromise => {
    process.once('SIGINT', () => resolvePromise())
    process.once('SIGTERM', () => resolvePromise())
  })
}

if (isEntryPoint(import.meta.url)) {
  // console has no write(): give the progress line one.
  process.exitCode = await main(process.argv.slice(2), { ...console, write: (text) => process.stdout.write(text) })
}
