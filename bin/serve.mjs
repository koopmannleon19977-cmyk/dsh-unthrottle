#!/usr/bin/env node
/**
 * `unthrottle serve`: a loopback Anthropic Messages and OpenAI chat-completions
 * endpoint in front of the same hub routes and pools the DSH plugin uses. The
 * serve key is generated on first start, kept under `$DSH_HOME` with the
 * plugin's other state and printed only when it is created (or rotated).
 *
 *   node bin/serve.mjs [--port 8787] [--host 127.0.0.1] [--pool pool/auto]
 *                      [--allow-remote] [--rotate-key] [--print-config <client>]
 *                      [--show-key] [--help]
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { BUILD_EDITION } from '../lib/edition.js'
import { createKeySource } from '../lib/hub/keys.js'
import { loadRegistry } from '../lib/hub/registry.js'
import { KEY_PLACEHOLDER, clientIds, printClientConfig, resolveClient } from '../lib/serve/clients.js'
import { buildServeHub } from '../lib/serve/hub.js'
import { createUsageTracker } from '../lib/cockpit/live.js'
import { createPlanRateLearner, planRatePath } from '../lib/plan-rate.js'
import { createLedger, ledgerPath } from '../lib/ledger.js'
import { bookUsage } from '../lib/booking.js'
import { ensureServeKey, serveKeyPath } from '../lib/serve/key.js'
import { DEFAULT_PING_MS, DEFAULT_PORT, assertBindHost, createServeServer } from '../lib/serve/server.js'
import { isEntryPoint } from './entry-point.mjs'
import { openStore } from './store.mjs'

/**
 * The user descriptor directory the running plugin also reads.
 * @returns {string}
 */
export function userDescriptorDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'providers.d')
}

/**
 * The CLI's credential view: the harness store when it can be opened, then the
 * process environment. A missing store is not fatal; API-key routes can still
 * be served from the environment. `open` is a test seam for the store opener.
 * @param {() => any} [open]
 * @returns {{ keys: any, store?: any }}
 */
export function openCredentials(open = openStore) {
  try {
    const opened = open()
    const keys = createKeySource({
      credentials: {
        async resolve(name) {
          const value = await opened.records.readRef(name)
          return value ? { value, source: 'store' } : undefined
        }
      }
    })
    return { keys, store: opened.store }
  } catch {
    return { keys: createKeySource() }
  }
}

/**
 * The meter objects the serve process books into. The plugin path builds the
 * same objects in index.js; the standalone CLI cannot read the profile row, so
 * it creates them here with the same files.
 * @param {{ home?: string }} [options]
 */
export function createServeMeter(options = {}) {
  const planRates = createPlanRateLearner({ path: planRatePath(options.home) })
  const ledger = createLedger({ path: ledgerPath(options.home) })
  const usage = createUsageTracker()
  void planRates.load()
  void ledger.load()
  const onRateLimit = (provider, headers) => {
    if (!usage.record(provider, headers)) return
    planRates.reading(provider, usage.get(provider))
    ledger.reading(provider, usage.get(provider))
  }
  // The hub calls this inside its own statistics guard, and bookUsage
  // swallows a ledger failure itself.
  const onUsage = (provider, model, used, extra) => {
    bookUsage({ provider, model, used, extra: extra || {}, ledger, planRates, usage })
  }
  const flush = async () => {
    await Promise.all([planRates.flush(), ledger.flush()])
  }
  return { planRates, ledger, usage, onUsage, onRateLimit, flush }
}

/**
 * Write what the meter holds. A failed write only loses this process's last
 * entries.
 * @param {{ flush: () => Promise<void> }|undefined} meter
 */
async function flushMeter(meter) {
  try {
    await meter?.flush()
  } catch {
    // best effort
  }
}

/**
 * Stop the server on a signal: write what the meter holds, close, write what the
 * close booked, exit 0. A failed write only loses this process's last entries.
 * @param {{ close: () => Promise<void> }} serve
 * @param {{ flush: () => Promise<void> }|undefined} meter
 * @param {(code: number) => void} [exit]
 * @param {Promise<void>} [firstFlush] the first write, started by the caller that
 *   must wait for it (a second signal); it starts here when omitted
 */
export async function shutdown(serve, meter, exit = (code) => process.exit(code), firstFlush = flushMeter(meter)) {
  await firstFlush
  await serve.close()
  // A request that is still running finishes inside the close, which waits for
  // the aborted handlers (bounded): its usage chunk books a ledger entry through
  // onUsage and its plan reading books an interval. The flush above wrote what
  // was pending when it started, and the meter's timers are unref'd, so an exit
  // here drops both.
  await flushMeter(meter)
  exit(0)
}

/** @returns {string} */
export function usageText() {
  return `usage: node bin/serve.mjs [--port <n>] [--host <addr>] [--pool pool/auto] [--allow-remote]
                           [--rotate-key] [--print-config <client>] [--show-key] [--help]

  --port <n>        TCP port (default: ${DEFAULT_PORT}; 0 picks a free one)
  --host <addr>     bind address (default: 127.0.0.1; loopback only)
  --pool <route>    route for requests whose model has no "provider/" prefix
                    (default: pool/auto)
  --allow-remote    allow a non-loopback host; the public README does not
                    advertise this
  --rotate-key      generate and print a new serve key, then exit
  --print-config <client>
                    print a ready-to-paste client recipe and exit; one of
                    ${clientIds()}
                    the key is a placeholder unless --show-key is also given
  --show-key        with --print-config, print the stored serve key instead of
                    the placeholder
  --help            this text

Endpoints:
  POST /v1/messages                 Anthropic Messages (stream and non-stream)
  POST /v1/messages/count_tokens    character-based input token estimate
  POST /v1/chat/completions         OpenAI chat completions (stream and non-stream)
  POST /v1/responses                OpenAI Responses, the format Codex speaks
  GET  /v1/models                   routes and pools this server can serve
  HEAD /api/hello                   liveness probe

The serve key is read from $DSH_HOME/unthrottle-serve.json; pass it as
"Authorization: Bearer <key>" or "x-api-key: <key>". It is printed once when it
is generated. No model is called by this help text; requests go to the hub.`
}

class UsageError extends Error {}

/**
 * @param {readonly string[]} argv
 * @returns {{ help: boolean, port: number, host: string, defaultPool: { provider: string, model: string }, allowRemote: boolean, rotateKey: boolean, printConfig: string|null, showKey: boolean }}
 */
export function parseArgs(argv) {
  /** @type {{ help: boolean, port: number, host: string, defaultPool: { provider: string, model: string }, allowRemote: boolean, rotateKey: boolean, printConfig: string|null, showKey: boolean }} */
  const options = {
    help: false,
    port: DEFAULT_PORT,
    host: '127.0.0.1',
    defaultPool: { provider: 'pool', model: 'auto' },
    allowRemote: false,
    rotateKey: false,
    printConfig: null,
    showKey: false
  }
  /** @param {number} index @param {string} flag @returns {string} */
  const value = (index, flag) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} needs a value`)
    return next
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--allow-remote') options.allowRemote = true
    else if (arg === '--rotate-key') options.rotateKey = true
    else if (arg === '--show-key') options.showKey = true
    else if (arg === '--print-config') {
      options.printConfig = value(index, arg).trim()
      if (!resolveClient(options.printConfig)) throw new UsageError(`--print-config needs a client id (${clientIds()})`)
      index += 1
    } else if (arg === '--port') {
      const port = Number(value(index, arg))
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port needs an integer between 0 and 65535`)
      options.port = port
      index += 1
    } else if (arg === '--host') {
      options.host = value(index, arg).trim()
      if (!options.host) throw new UsageError('--host needs an address')
      index += 1
    } else if (arg === '--pool') {
      const raw = value(index, arg).trim()
      const id = raw.startsWith('pool/') ? raw.slice(5) : raw
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw new UsageError('--pool needs a pool id such as pool/auto')
      options.defaultPool = { provider: 'pool', model: id }
      index += 1
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  if (options.showKey && !options.printConfig) throw new UsageError('--show-key only works together with --print-config')
  if (options.rotateKey && options.printConfig) throw new UsageError('--rotate-key and --print-config cannot be combined')
  return options
}

/**
 * @param {readonly string[]} argv
 * @param {{ log: (...args: any[]) => void, error: (...args: any[]) => void }} [io]
 * @param {{ buildHub?: Function, loadRegistry?: Function, openCredentials?: Function, buildServeHub?: Function,
 *   keyPath?: string, pingMs?: number, onListening?: Function,
 *   signals?: { on: (signal: string, listener: () => void) => any }, exit?: (code: number) => void }} [deps] injected by tests
 * @returns {Promise<number>}
 */
export async function main(argv, io = console, deps = {}) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    io.error(`serve: ${error instanceof Error ? error.message : String(error)}`)
    io.error(usageText())
    return 2
  }
  if (options.help) {
    io.log(usageText())
    return 0
  }
  if (options.printConfig) {
    const client = resolveClient(options.printConfig)
    if (!client) {
      io.error(`serve: unknown client ${JSON.stringify(options.printConfig)}; known: ${clientIds()}`)
      return 2
    }
    let key = KEY_PLACEHOLDER
    if (options.showKey) {
      try {
        key = (await ensureServeKey({ path: deps.keyPath || serveKeyPath() })).key
      } catch (error) {
        io.error(`serve: cannot read or write the serve key: ${error instanceof Error ? error.message : String(error)}`)
        return 1
      }
    }
    const port = options.port === 0 ? '<port>' : options.port
    io.log(printClientConfig(client.id, { origin: `http://${options.host}:${port}`, key }))
    return 0
  }
  try {
    assertBindHost(options.host, options.allowRemote)
  } catch (error) {
    io.error(`serve: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  const keyFile = deps.keyPath || serveKeyPath()
  let ensured
  try {
    ensured = await ensureServeKey({ path: keyFile, rotate: options.rotateKey })
  } catch (error) {
    io.error(`serve: cannot read or write ${keyFile}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  if (ensured.created) {
    io.log(`serve key: ${ensured.key}`)
    io.log(`stored in ${ensured.path}; pass it as "Authorization: Bearer <key>" or "x-api-key: <key>"`)
  } else {
    io.log(`serve: using the stored key in ${ensured.path} (run with --rotate-key to replace it)`)
  }
  if (options.rotateKey) return 0
  // The meter files live beside the serve key, in the DSH home.
  const meter = createServeMeter({ home: dirname(keyFile) })
  const hooks = { onUsage: meter.onUsage, onRateLimit: meter.onRateLimit }
  let built
  try {
    if (typeof deps.buildHub === 'function') {
      built = await deps.buildHub({ ...options, hooks })
    } else {
      const registry = await (deps.loadRegistry || loadRegistry)({ overrides: [userDescriptorDir()] })
      for (const issue of registry.errors) io.error(`serve: ${issue.message}`)
      const credentials = (deps.openCredentials || openCredentials)()
      built = await (deps.buildServeHub || buildServeHub)({
        descriptors: registry.descriptors,
        edition: BUILD_EDITION,
        keys: credentials.keys,
        ...(credentials.store ? { store: credentials.store } : {}),
        hooks
      })
    }
  } catch (error) {
    io.error(`serve: cannot build the hub: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  if (built.skipped?.length) {
    io.log(`serve: ${built.descriptors.length} route(s), ${built.skipped.length} skipped for a missing credential or edition`)
  }
  const serve = createServeServer({
    hub: built.hub,
    key: ensured.key,
    defaultPool: options.defaultPool,
    models: built.models || [],
    port: options.port,
    host: options.host,
    allowRemote: options.allowRemote,
    pingMs: Number.isFinite(deps.pingMs) ? deps.pingMs : DEFAULT_PING_MS
  })
  try {
    const bound = await serve.listen()
    io.log(`unthrottle serve: ${bound.url}`)
    io.log(`  POST /v1/messages, POST /v1/messages/count_tokens, POST /v1/chat/completions, GET /v1/models`)
    io.log(`  ${Array.isArray(built.models) ? built.models.length : 0} model(s); default route for unprefixed models: ${options.defaultPool.provider}/${options.defaultPool.model}`)
    if (typeof deps.onListening === 'function') deps.onListening(serve, bound)
  } catch (error) {
    io.error(`serve: cannot listen on ${options.host}:${options.port}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const exit = deps.exit || ((code) => process.exit(code))
  const signals = deps.signals || process
  /** @type {Promise<void>|undefined} the first shutdown's meter write */
  let firstFlush
  for (const signal of ['SIGINT', 'SIGTERM']) {
    signals.on(signal, () => {
      if (firstFlush) {
        // The first shutdown is writing the meter, or already wrote it and is
        // waiting for the running handlers. A second signal is the user telling
        // that grace to stop, so skip the wait and do not start a shutdown that
        // waits again. It still lets the first write finish: process.exit would
        // cut it off and lose the entries it is writing.
        void firstFlush.then(() => exit(0))
        return
      }
      firstFlush = flushMeter(meter)
      void shutdown(serve, meter, exit, firstFlush)
    })
  }
  return 0
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => {
    console.error(`serve: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
