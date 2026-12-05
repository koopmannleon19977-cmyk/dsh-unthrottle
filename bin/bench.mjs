#!/usr/bin/env node
/**
 * The continuation bench command. Thin on purpose: it parses the flags, runs
 * the seeded matrix through `lib/bench` and prints the markdown report. The
 * JSON report goes to the file named by `--json`.
 *
 *   node bin/bench.mjs continuation [--seeds N] [--json <file>] [--demo] [--half-json]
 *
 * The bench is offline: it starts fake providers on 127.0.0.1 and calls no
 * model. `--demo` replays one cross-provider cut as a readable timeline.
 */

import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { runDemo } from '../lib/bench/demo.js'
import { buildReport, renderJson, renderMarkdown } from '../lib/bench/report.js'
import { runMatrix } from '../lib/bench/run.js'
import { HALF_JSON_CUT_POINTS } from '../lib/bench/scenario.js'
import { isEntryPoint } from './entry-point.mjs'

/** The default number of seeds per cut point and member pair. */
export const DEFAULT_SEEDS = 20

/**
 * The command help.
 * @returns {string}
 */
export function usageText() {
  return `usage: node bin/bench.mjs continuation [--seeds <n>] [--json <file>] [--demo] [--half-json]

  continuation         run the seeded matrix through the loopback fakes and
                       the real hub adapter, pool and protocol parsers
  --seeds <n>          seeds per cut point and member pair (default: ${DEFAULT_SEEDS})
  --json <file>        write the full report as JSON to this file
  --demo               print one cross-provider cut as a timeline instead
  --half-json          run the half-JSON cut points (a cut inside a tool call's JSON)
  --help               this text

Three arms run on every scenario: unthrottle (pool continuation on),
plain-failover (pool.continuation: false) and a text-only emulation that only
continues when the cut left text. Loopback only; no model call, no network.`
}

export class UsageError extends Error {}

/**
 * @param {readonly string[]} argv
 * @returns {{ help: boolean, demo: boolean, seeds: number, json: string | null, halfJson?: boolean }}
 */
export function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { help: true, demo: false, seeds: DEFAULT_SEEDS, json: null }
  }
  if (argv[0] !== 'continuation') {
    throw new UsageError(argv[0] === undefined ? 'missing the continuation command' : `unknown command ${JSON.stringify(argv[0])}`)
  }
  /** @type {{ help: boolean, demo: boolean, seeds: number, json: string | null, halfJson?: boolean }} */
  const options = { help: false, demo: false, seeds: DEFAULT_SEEDS, json: null }
  /** @param {number} index @param {string} flag @returns {string} */
  const value = (index, flag) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} needs a value`)
    return next
  }
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--seeds') {
      const raw = value(index, arg)
      const seeds = Number(raw)
      if (!Number.isInteger(seeds) || seeds < 1) throw new UsageError(`--seeds needs a positive integer, got ${JSON.stringify(raw)}`)
      options.seeds = seeds
      index += 1
      continue
    }
    if (arg === '--json') {
      options.json = resolve(value(index, arg))
      index += 1
      continue
    }
    if (arg === '--demo') {
      options.demo = true
      continue
    }
    if (arg === '--half-json') {
      options.halfJson = true
      continue
    }
    throw new UsageError(`unknown argument ${JSON.stringify(arg)}`)
  }
  if (options.demo && options.json) throw new UsageError('--demo and --json cannot be combined')
  if (options.demo && options.halfJson) throw new UsageError('--demo and --half-json cannot be combined')
  return options
}

/**
 * Run the command.
 * @param {readonly string[]} argv
 * @param {{ log: (...args: any[]) => void, error: (...args: any[]) => void }} [io]
 * @param {{ matrix: typeof runMatrix, demo: typeof runDemo }} [runner] injected by tests
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = console, runner = { matrix: runMatrix, demo: runDemo }) {
  /** @type {ReturnType<typeof parseArgs>} */
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    io.error(`bench: ${error instanceof Error ? error.message : String(error)}`)
    io.error(usageText())
    return 2
  }
  if (options.help) {
    io.log(usageText())
    return 0
  }
  try {
    if (options.demo) {
      io.log(await runner.demo())
      return 0
    }
    const cutPoints = options.halfJson ? { cutPoints: HALF_JSON_CUT_POINTS } : {}
    const results = await runner.matrix({ seeds: options.seeds, ...cutPoints })
    const report = buildReport(results, { seeds: options.seeds, ...cutPoints })
    io.log(renderMarkdown(report))
    if (options.json) await writeFile(options.json, `${renderJson(report)}\n`, 'utf8')
    return 0
  } catch (error) {
    io.error(`bench: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
