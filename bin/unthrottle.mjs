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
 *   dsh-unthrottle smoke <provider> <model> [flags]
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CLAUDE } from '../lib/provider-auth.js'
import { isEntryPoint } from './entry-point.mjs'

const here = dirname(fileURLToPath(import.meta.url))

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
  const commands = ['status', 'login', 'accounts', 'switch', 'doctor', 'migrate', ...(claude ? ['usage'] : []), 'test', 'providers', 'smoke']
  return [
    `usage: dsh-unthrottle <${commands.join(' | ')}> [arguments]`,
    '',
    '  status                       stored grants, expiry, blocks and leftover copies',
    `  login <provider>             sign in (${claude ? 'anthropic | ' : ''}xai | openai | antigravity)`,
    '  accounts [provider]          list named accounts of a provider',
    '  switch <provider> <slot>     activate a named account (default for the unnamed one)',
    '  doctor                       auth diagnostics; checks the credential ACL on Windows',
    '  migrate                      move legacy grants and account copies',
    ...(claude ? ['  usage [provider]             plan windows from the last reading'] : []),
    '  test <provider>              live catalog of one provider',
    '  providers [args]             registry, key set/unset, list, pool (default: list)',
    '  smoke <provider> <model> [flags]   live probe of one model',
    '',
    'Every subcommand forwards its arguments unchanged; run the script directly',
    'for its full help: node bin/login.mjs, node bin/providers.mjs, node bin/smoke.mjs'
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
