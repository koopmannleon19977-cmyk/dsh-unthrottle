#!/usr/bin/env node
/**
 * Provider registry CLI for the BYOK hub.
 *
 *   node bin/providers.mjs list [--json] [--dir <path>]   what the registry declares
 *   node bin/providers.mjs test <provider> [--dir <path>]  live catalog with the stored or env key
 *   node bin/providers.mjs key set <provider>              store the key (read from stdin, never echoed)
 *   node bin/providers.mjs key unset <provider>            remove the stored key
 *   node bin/providers.mjs pool [--json]                   which member served each pool, recent failovers
 *
 * Keys live as refs in the harness credential store ($DSH_HOME/.credentials.yaml)
 * under the descriptor's `auth.env` name, written under the store's lock, so
 * the running harness picks a new key up without a restart. The process
 * environment still works and is read after the store.
 *
 * `list` never touches the network and never prints a key, only where it
 * comes from. `test` exits 3 when no key is found, 2 on an unknown provider or
 * a protocol that is not implemented yet, and 1 when the provider rejects the
 * request.
 */
import { createInterface } from 'node:readline'
import { isEntryPoint } from './entry-point.mjs'

import { createKeySource } from '../lib/hub/keys.js'
import { legacyPoolStatusPath, poolStatusPath, readPoolStatus } from '../lib/hub/pool-status.js'
import { implementedProtocols, protocols } from '../lib/hub/protocols/index.js'
import { loadRegistry } from '../lib/hub/registry.js'
import { onJsonTruncated } from '../lib/sse.js'
import { harnessCredentialsPath, loadYaml, dshHome } from './store.mjs'
import { createFileRecordBackend } from '../lib/record-file.js'
import { join } from 'node:path'

const USAGE = [
  'usage: node bin/providers.mjs list [--json] [--dir <path>]',
  '       node bin/providers.mjs test <provider> [--dir <path>]',
  '       node bin/providers.mjs key set|unset <provider> [--dir <path>]',
  '       node bin/providers.mjs pool [--json]',
  '',
  '  list              descriptors, protocol, base URL and where the key comes from',
  '  test <provider>   live model catalog with the stored or environment key',
  '  key set <id>      store the key in the harness credential store (stdin, not echoed)',
  '  key unset <id>    remove the stored key',
  '  pool              last serving member per pool and recent failovers (written by the running plugin)',
  '',
  `protocols implemented: ${implementedProtocols().join(', ')}`
].join('\n')

const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const EXIT_NO_KEY = 3

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const args = [...argv]
  /** @type {{ command: string, json: boolean, dir?: string, provider?: string, action?: string, help: boolean }} */
  const parsed = { command: 'list', json: false, help: false }
  if (args[0] && !args[0].startsWith('-')) parsed.command = args.shift()
  if (parsed.command === 'key' && args[0] && !args[0].startsWith('-')) parsed.action = args.shift()
  while (args.length > 0) {
    const arg = args.shift()
    if (arg === '--help' || arg === '-h') parsed.help = true
    else if (arg === '--json') parsed.json = true
    else if (arg === '--dir') {
      const value = args.shift()
      if (!value) throw new Error('--dir needs a path')
      parsed.dir = value
    } else if ((parsed.command === 'test' || parsed.command === 'key') && !parsed.provider && !arg.startsWith('-')) {
      parsed.provider = arg
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!['list', 'test', 'key', 'pool'].includes(parsed.command)) {
    throw new Error(`unknown command: ${parsed.command}`)
  }
  if (parsed.command === 'key' && parsed.action !== 'set' && parsed.action !== 'unset') {
    throw new Error('key needs "set" or "unset"')
  }
  return parsed
}

/**
 * @param {string} value
 * @param {number} width
 */
function pad(value, width) {
  const text = String(value ?? '')
  return text.length >= width ? text : `${text}${' '.repeat(width - text.length)}`
}

/**
 * The CLI's credential view: the harness store when it can be opened, then the
 * process environment.
 */
function openKeys() {
  try {
    const records = createFileRecordBackend({ path: harnessCredentialsPath(), yaml: loadYaml() })
    return {
      records,
      keys: createKeySource({
        credentials: {
          async resolve(name) {
            const value = await records.readRef(name)
            return value ? { value, source: 'store' } : undefined
          }
        }
      })
    }
  } catch {
    return { records: undefined, keys: createKeySource() }
  }
}

/**
 * @param {any} descriptor
 * @param {ReturnType<typeof createKeySource>} keys
 */
async function credentialState(descriptor, keys) {
  if (!descriptor.auth) return 'oauth'
  if (descriptor.auth.type === 'none') return 'local'
  const hit = await keys.resolve(descriptor.auth.env)
  return hit ? hit.source : 'missing'
}

/**
 * @param {{ dir: string, descriptors: any[], origins?: Map<string, string>, errors: Array<{file: string, message: string}> }} registry
 * @param {boolean} json
 * @param {ReturnType<typeof createKeySource>} keys
 */
async function printList(registry, json, keys) {
  const states = new Map()
  for (const descriptor of registry.descriptors) states.set(descriptor.id, await credentialState(descriptor, keys))
  const rows = registry.descriptors.map(descriptor => {
    const state = states.get(descriptor.id)
    return {
      id: descriptor.id,
      name: descriptor.name,
      protocol: descriptor.protocol,
      implemented: Boolean(protocols[descriptor.protocol]),
      baseUrl: descriptor.baseUrl,
      ...(descriptor.auth?.type === 'api-key'
        ? {
            auth: {
              env: descriptor.auth.env,
              header: descriptor.auth.header,
              ...(descriptor.auth.scheme ? { scheme: descriptor.auth.scheme } : {})
            }
          }
        : descriptor.auth ? { auth: { type: 'none' } } : {}),
      key: state,
      ...(descriptor.policy ? { policy: descriptor.policy } : {}),
      ...(descriptor.native ? { native: true } : {}),
      ...(descriptor.preset ? { preset: descriptor.preset } : {}),
      ...(registry.origins?.get(descriptor.id) && !registry.origins.get(descriptor.id).startsWith(registry.dir)
        ? { origin: registry.origins.get(descriptor.id) }
        : {}),
      ...(descriptor.models ? { models: descriptor.models.map(model => model.id) } : {})
    }
  })
  const credential = (row) => {
    let text = row.key === 'oauth' ? 'oauth grant' : row.key === 'local' ? 'local, no key' : `${row.auth.env} ${row.key}`
    if (row.policy && row.policy !== 'standard') text += ' (opt-in)'
    if (row.native) text += ' (native)'
    if (row.origin) text += ' (user)'
    return text
  }
  if (json) {
    console.log(JSON.stringify({
      dir: registry.dir,
      providers: rows,
      errors: registry.errors
    }, null, 2))
    return
  }
  const headers = ['id', 'name', 'protocol', 'impl', 'credential', 'base url']
  const width = [
    Math.max(headers[0].length, ...rows.map(row => row.id.length)),
    Math.max(headers[1].length, ...rows.map(row => row.name.length)),
    Math.max(headers[2].length, ...rows.map(row => row.protocol.length)),
    headers[3].length,
    Math.max(headers[4].length, ...rows.map(row => credential(row).length)),
    headers[5].length
  ]
  console.log(`registry: ${registry.dir}`)
  console.log(rows.length === 0 ? '  (no descriptors)' : [
    headers.map((header, index) => pad(header, width[index])).join('  '),
    ...rows.map(row => [
      pad(row.id, width[0]),
      pad(row.name, width[1]),
      pad(row.protocol, width[2]),
      pad(row.implemented ? 'yes' : '-', width[3]),
      pad(credential(row), width[4]),
      pad(row.baseUrl, width[5])
    ].join('  '))
  ].join('\n'))
}

/**
 * @param {{ descriptors: any[], byId: Map<string, any> }} registry
 * @param {string} provider
 * @param {ReturnType<typeof createKeySource>} keys
 */
async function printTest(registry, provider, keys) {
  const descriptor = registry.byId.get(provider)
  if (!descriptor) {
    console.error(`unknown provider: ${provider}`)
    console.error(`available: ${registry.descriptors.map(entry => entry.id).join(', ') || '(none)'}`)
    return EXIT_USAGE
  }
  const protocol = protocols[descriptor.protocol]
  if (!protocol) {
    console.error(`${provider}: protocol "${descriptor.protocol}" has no implementation yet`)
    console.error(`implemented: ${implementedProtocols().join(', ')}`)
    return EXIT_USAGE
  }
  if (!descriptor.auth) {
    console.error(`${provider}: OAuth-only descriptor; run "node bin/login.mjs login ${descriptor.preset.provider}"`)
    return EXIT_NO_KEY
  }
  let apiKey = ''
  if (descriptor.auth.type === 'api-key') {
    const hit = await keys.resolve(descriptor.auth.env)
    if (!hit) {
      console.error(`${provider}: missing ${descriptor.auth.env}; run "node bin/providers.mjs key set ${provider}" or export it`)
      return EXIT_NO_KEY
    }
    apiKey = hit.value
  }
  try {
    const { source, models } = await protocol.listModels({ descriptor, apiKey })
    console.log(`${provider}: ${models.length} models (${source})`)
    for (const model of models) {
      const details = [
        ...(model.name && model.name !== model.id ? [model.name] : []),
        ...(model.contextWindow ? [`${model.contextWindow} tokens`] : [])
      ]
      console.log(`  ${model.id}${details.length ? `  (${details.join(', ')})` : ''}`)
    }
    return EXIT_OK
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return EXIT_FAILED
  }
}

/**
 * Read one key without echoing it: piped stdin as is, or a muted prompt on a
 * terminal.
 */
async function readSecret(prompt) {
  if (!process.stdin.isTTY) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    return Buffer.concat(chunks).toString('utf8')
  }
  return await new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    // Node's readline hides echo through this private hook; the prompt stays visible.
    ;/** @type {any} */ (rl)._writeToOutput = (text) => {
      if (text.includes(prompt)) process.stderr.write(prompt)
    }
    rl.question(prompt, (answer) => {
      rl.close()
      process.stderr.write('\n')
      resolve(answer)
    })
  })
}

/**
 * @param {{ byId: Map<string, any>, descriptors: any[] }} registry
 * @param {string} action
 * @param {string} provider
 */
async function keyCommand(registry, action, provider) {
  const descriptor = registry.byId.get(provider)
  if (!descriptor) {
    console.error(`unknown provider: ${provider}`)
    return EXIT_USAGE
  }
  if (descriptor.auth?.type !== 'api-key') {
    console.error(`${provider}: ${descriptor.auth ? 'a local endpoint needs no key' : 'OAuth-only; use node bin/login.mjs'}`)
    return EXIT_USAGE
  }
  let records
  try {
    records = createFileRecordBackend({ path: harnessCredentialsPath(), yaml: loadYaml() })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return EXIT_FAILED
  }
  const env = descriptor.auth.env
  if (action === 'unset') {
    try {
      const existing = await records.readRef(env)
      if (!existing) {
        console.log(`${provider}: ${env} is not set in ${harnessCredentialsPath()}`)
        return EXIT_OK
      }
      await records.unsetRef(env)
    } catch (error) {
      console.error(`${provider}: could not remove ${env}: ${error instanceof Error ? error.message : String(error)}`)
      return EXIT_FAILED
    }
    console.log(`${provider}: removed ${env} from ${harnessCredentialsPath()}`)
    return EXIT_OK
  }
  const value = String(await readSecret(`${env} for ${descriptor.name}: `)).trim()
  if (!value) {
    console.error(`${provider}: no key read; pipe it in or type it at the prompt`)
    return EXIT_USAGE
  }
  if (/\s/.test(value) || value.length > 4096) {
    console.error(`${provider}: the key must be one token without whitespace`)
    return EXIT_USAGE
  }
  try {
    await records.setRef(env, value)
  } catch (error) {
    console.error(`${provider}: could not store ${env}: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT_FAILED
  }
  console.log(`${provider}: stored ${env} (${value.length} characters) in ${harnessCredentialsPath()}`)
  if (descriptor.policy && descriptor.policy !== 'standard') {
    console.log(`${provider}: policy ${descriptor.policy}; the route registers after you add it to hub.optIn`)
  }
  if (descriptor.native) {
    console.log(`${provider}: the harness serves this id natively; add it to hub.optIn to use the hub route instead`)
  }
  return EXIT_OK
}

/**
 * @param {boolean} json
 */
async function poolCommand(json) {
  const path = poolStatusPath(dshHome())
  const status = (await readPoolStatus(path)) || (await readPoolStatus(legacyPoolStatusPath(dshHome())))
  if (json) {
    console.log(JSON.stringify({ path, ...(status || { pools: {} }) }, null, 2))
    return EXIT_OK
  }
  if (!status || Object.keys(status.pools).length === 0) {
    console.log(`no pool activity recorded yet (${path}); send one turn on pool/auto first`)
    return EXIT_OK
  }
  for (const [id, pool] of Object.entries(status.pools)) {
    console.log(`pool/${id}: served by ${pool.servedBy || '(nothing yet)'}${pool.servedAt ? ` at ${pool.servedAt}` : ''}, ${pool.calls || 0} call${pool.calls === 1 ? '' : 's'} since start`)
    for (const failover of (pool.failovers || []).slice(0, 5)) {
      console.log(`  ${failover.at}  ${failover.member} ${failover.code}${failover.status ? ` ${failover.status}` : ''}, cooling ${failover.cooldownS} s${failover.next ? ` -> ${failover.next}` : ''}`)
    }
  }
  return EXIT_OK
}

async function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(USAGE)
    return EXIT_USAGE
  }
  if (parsed.help) {
    console.log(USAGE)
    return EXIT_OK
  }
  if ((parsed.command === 'test' || parsed.command === 'key') && !parsed.provider) {
    console.error(`${parsed.command} needs a provider id`)
    console.error(USAGE)
    return EXIT_USAGE
  }

  let registry
  try {
    registry = await loadRegistry(parsed.dir
      ? { dir: parsed.dir }
      : { overrides: [join(dshHome(), 'providers.d')] })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return EXIT_USAGE
  }
  for (const issue of registry.errors) console.error(`error: ${issue.message}`)

  if (parsed.command === 'pool') {
    return poolCommand(parsed.json)
  }
  if (parsed.command === 'key') {
    return keyCommand(registry, parsed.action, parsed.provider)
  }

  const { keys } = openKeys()
  if (parsed.command === 'test') {
    const result = await printTest(registry, parsed.provider, keys)
    return registry.errors.length > 0 ? EXIT_FAILED : result
  }

  await printList(registry, parsed.json, keys)
  if (!parsed.json) {
    const suffix = registry.errors.length === 0
      ? 'no invalid descriptor'
      : `${registry.errors.length} invalid descriptor${registry.errors.length === 1 ? '' : 's'}`
    console.log(`${registry.descriptors.length} provider${registry.descriptors.length === 1 ? '' : 's'}, ${suffix}`)
  }
  return registry.errors.length > 0 ? EXIT_FAILED : EXIT_OK
}

const isMain = isEntryPoint(import.meta.url)
if (isMain) {
  // A catalog above the JSON cap is dropped; the CLI says so on stderr.
  onJsonTruncated((message) => process.stderr.write(`warning: ${message}\n`))
  process.exitCode = await main()
}
