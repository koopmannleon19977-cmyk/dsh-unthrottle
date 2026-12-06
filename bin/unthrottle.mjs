#!/usr/bin/env node
/**
 * One command for the published package: `bin` installs this file as
 * `dsh-unthrottle`, and it forwards to the scripts beside it so a user does not
 * have to remember three paths. Every subcommand keeps its own arguments and
 * exit code; an unknown command prints the usage and exits 2.
 *
 *   dsh-unthrottle status                  grants, expiry and blocks
 *   dsh-unthrottle login <provider>        sign in
 *   dsh-unthrottle providers [args]        registry, keys and pool status
 *   dsh-unthrottle twin [flags]            replay the session logs under competing policies
 *   dsh-unthrottle bench continuation [flags]  measure mid-stream continuation offline
 *   dsh-unthrottle conformance <--self | --proxy | --check>  check the continuation contract
 *   dsh-unthrottle serve [flags]           loopback endpoints in front of the hub and pools
 *   dsh-unthrottle smoke <provider> <model> [flags]
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BUILD_EDITION, missingProvider, notInBuild } from '../lib/edition.js'
import { CLAUDE } from '../lib/provider-auth.js'
import { AUP_URL, CONSUMER_OAUTH, patchLine } from '../lib/compliance.js'
import { isEntryPoint } from './entry-point.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * The acknowledgement line for a consumer-plan route. The command writes
 * nothing: the config belongs to the profile the human edits. A route the
 * build leaves out (the Claude plan route in the public edition) has nothing
 * to register, so it is answered with an error whose `code` is `NOT_IN_BUILD`.
 * @param {string} [provider]
 * @param {'private'|'public'} [edition]
 * @returns {string}
 */
export function ackText(provider = 'anthropic', edition = BUILD_EDITION) {
  const id = String(provider || '').trim().toLowerCase()
  const missing = missingProvider(id, edition)
  if (missing) throw Object.assign(new RangeError(notInBuild([missing])), { code: 'NOT_IN_BUILD' })
  if (!CONSUMER_OAUTH.includes(id)) {
    throw new TypeError(`no consumer-plan route needs an acknowledgement for "${String(provider || '').slice(0, 32)}"; known: ${CONSUMER_OAUTH.join(', ')}`)
  }
  return [
    "Add this line to the unthrottle row's config in cordis.patch.yml (this command writes nothing):",
    `  ${patchLine(id)}`,
    '',
    'The route registers after the profile reloads. An API-key route needs no acknowledgement.',
    `Terms: ${AUP_URL}`
  ].join('\n')
}

/**
 * `dsh-unthrottle ack <provider>`: print the line, answer a route this build
 * lacks with "not in this build" (exit 1, like bin/login.mjs), and a provider
 * that needs no acknowledgement with a usage error (exit 2).
 * @param {string} [provider]
 * @param {{ edition?: 'private'|'public', log?: (line: string) => void, error?: (line: string) => void }} [options]
 * @returns {number} the exit code to report
 */
export function ackCommand(provider, { edition = BUILD_EDITION, log = console.log, error = console.error } = {}) {
  try {
    log(ackText(provider, edition))
    return 0
  } catch (failure) {
    if (failure?.code === 'NOT_IN_BUILD') {
      error(failure.message)
      return 1
    }
    error(`dsh-unthrottle: ${failure instanceof Error ? failure.message : String(failure)}`)
    return 2
  }
}

/**
 * The subcommand table. `args` are appended before the command line, so the
 * login script receives its own verb (`login.mjs login <provider>`).
 */
const COMMANDS = {
  status: { script: 'login.mjs', args: ['status'] },
  login: { script: 'login.mjs', args: ['login'] },
  accounts: { script: 'login.mjs', args: ['accounts'] },
  switch: { script: 'login.mjs', args: ['switch'] },
  doctor: { script: 'login.mjs', args: ['doctor'] },
  migrate: { script: 'login.mjs', args: ['migrate'] },
  usage: { script: 'login.mjs', args: ['usage'] },
  test: { script: 'login.mjs', args: ['test'] },
  providers: { script: 'providers.mjs', args: [] },
  twin: { script: 'twin.mjs', args: [] },
  bench: { script: 'bench.mjs', args: [] },
  conformance: { script: 'conformance.mjs', args: [] },
  serve: { script: 'serve.mjs', args: [] },
  smoke: { script: 'smoke.mjs', args: [] }
}

/**
 * The help text of one edition. The public build has no Claude OAuth client
 * (`CLAUDE.CLIENT_ID` is empty), so it neither offers `login anthropic` nor the
 * Claude plan-window `usage` command; `bin/login.mjs` filters the same way.
 * @param {boolean} [claude] whether this build carries the Claude subscription route
 * @returns {string}
 */
export function usageText(claude = Boolean(CLAUDE.CLIENT_ID)) {
  const commands = ['status', 'login', 'accounts', 'switch', 'doctor', 'migrate', ...(claude ? ['usage', 'ack'] : []), 'test', 'providers', 'twin', 'bench', 'conformance', 'serve', 'smoke']
  return [
    `usage: dsh-unthrottle <${commands.join(' | ')}> [arguments]`,
    '',
    '  status                       stored grants, expiry, blocks and leftover copies',
    `  login <provider>             sign in (${claude ? 'anthropic | ' : ''}xai | openai | antigravity)`,
    '  accounts [provider]          list named accounts of a provider',
    '  switch <provider> <slot>     activate a named account (default for the unnamed one)',
    '  doctor                       auth diagnostics; checks the credential ACL on Windows',
    '  migrate                      move legacy grants and account copies',
    ...(claude ? ['  usage [provider]             plan windows from the last reading', '  ack <provider>               print the consumer-plan acknowledgement line (writes nothing)'] : []),
    '  test <provider>              live catalog of one provider',
    '  providers [args]             registry, key set/unset, list, pool (default: list)',
    '  twin [flags]                 offline replay: which cache and compaction policy would have cost least',
    '  bench continuation [flags]   offline bench: fake providers cut the stream, three arms measure the turn',
    '  conformance <--self | --proxy | --check>   continuation contract: invariants on the bench, a cutting proxy, a recorded stream',
    '  serve [flags]                loopback Messages/Chat endpoints in front of the hub and pools',
    '  smoke <provider> <model> [flags]   live probe of one model',
    '',
    'Every subcommand forwards its arguments unchanged; run the script directly',
    'for its full help: node bin/login.mjs, node bin/providers.mjs, node bin/twin.mjs, node bin/smoke.mjs'
  ].join('\n')
}

export const USAGE = usageText()

/**
 * Map one command line onto a script and its arguments.
 * @param {readonly string[]} argv
 * @returns {{ script: string, args: string[] } | null} null for an unknown command
 */
export function dispatch(argv) {
  const [command, ...rest] = argv
  const entry = COMMANDS[command]
  if (!entry) return null
  return { script: entry.script, args: [...entry.args, ...rest] }
}

/**
 * @param {readonly string[]} argv
 * @returns {number} the exit code to report
 */
function main(argv) {
  if (argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    console.log(USAGE)
    return 0
  }
  if (argv[0] === 'ack') return ackCommand(argv[1])
  const target = dispatch(argv)
  if (!target) {
    console.error(USAGE)
    return 2
  }
  const result = spawnSync(process.execPath, [join(here, target.script), ...target.args], { stdio: 'inherit' })
  if (result.error) {
    console.error(`dsh-unthrottle: cannot run ${target.script}: ${result.error.message}`)
    return 1
  }
  return typeof result.status === 'number' ? result.status : 1
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2))
