#!/usr/bin/env node
/**
 * Grant management for Unthrottle. Grants are records in the harness
 * credential store (`$DSH_HOME/.credentials.yaml`, scope `unthrottle`);
 * every write takes the same lock the running harness takes.
 *
 *   node bin/login.mjs status                 what is stored and when it expires
 *   node bin/login.mjs login <provider> [--account <name>]  sign in (anthropic | xai | openai | antigravity)
 *   node bin/login.mjs login openai --new-registration [--account <name>]  forget that slot's kept ChatGPT app registration first
 *   node bin/login.mjs accounts [provider]    every account of a provider, its label and which is active
 *   node bin/login.mjs switch <provider> <slot>  make a named account active ("default" or "-": the unnamed one)
 *   node bin/login.mjs test <provider>        list live models with the stored grant
 *   node bin/login.mjs doctor                 token state, refresh and live catalog per provider
 *   node bin/login.mjs usage [anthropic]      the plan's five-hour and seven-day windows
 *   node bin/login.mjs migrate                move abo-providers/* records and 0.2–0.4 grant copies into unthrottle/*
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

import * as antigravityAuth from '../lib/antigravity-auth.js'
import { normalizeSlot } from '../lib/accounts.js'
import { CREDENTIAL_PROVIDERS, LEGACY_RECORD_SCOPE, RECORD_SCOPE, REFRESH, legacyGrantFile, legacyRecordKey, legacyRefName, migrateLegacyGrants, migrateRecordScope, parseGrant, recordKey } from '../lib/credentials.js'
import { BUILD_EDITION, notInBuild as notInBuildText, subscriptionProviders } from '../lib/edition.js'
import * as openaiAuth from '../lib/openai-auth.js'
import { createRegistrations } from '../lib/openai-registration.js'
import { CLAUDE, loginClaude, loginXai } from '../lib/provider-auth.js'
import * as anthropic from '../lib/providers/anthropic.js'
import * as antigravity from '../lib/providers/antigravity.js'
import * as openai from '../lib/providers/openai.js'
import * as xai from '../lib/providers/xai.js'
import { formatPlanUsage, parsePlanUsage } from '../lib/usage.js'
import { openStore } from './store.mjs'

const PROVIDERS = { anthropic, xai, openai, antigravity }
/** Providers this build can sign in; the public edition ships without the Claude OAuth client. */
const SIGN_IN = CLAUDE.CLIENT_ID ? 'anthropic|xai|openai|antigravity' : 'xai|openai|antigravity'
const USAGE = `usage: node bin/login.mjs [status | login <${SIGN_IN}> [--account <name>] [--new-registration] | accounts [provider] | switch <provider> <slot> | test <provider> | doctor | usage | migrate]`

/** A usage mistake: the caller gets the usage text and exit code 2. */
class UsageError extends Error {}

/**
 * The options this CLI takes are `--account <name>` and `--new-registration`;
 * anything else that looks like an option is a usage mistake instead of being
 * silently ignored. `-` stays positional because it names the default account
 * of `switch`.
 * @param {string[]} argv
 * @returns {{ positional: string[], flags: { account?: string, newRegistration?: boolean } }}
 */
export function parseCliArgs(argv) {
  /** @type {string[]} */
  const positional = []
  /** @type {{ account?: string, newRegistration?: boolean }} */
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--account') {
      const value = argv[index + 1]
      if (value === undefined) throw new UsageError('--account needs a name')
      flags.account = value
      index += 1
    } else if (arg.startsWith('--account=')) {
      flags.account = arg.slice('--account='.length)
    } else if (arg === '--new-registration') {
      flags.newRegistration = true
    } else if (arg.startsWith('--')) {
      throw new UsageError(`unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

/**
 * An account name as the index stores it: the slot is the lowercase record
 * suffix, the label keeps what the human typed.
 * @param {unknown} value
 * @returns {{ slot: string, label: string } | undefined}
 */
export function accountFromName(value) {
  const raw = String(value ?? '').trim().slice(0, 60)
  const slot = normalizeSlot(raw)
  return slot ? { slot, label: raw || slot } : undefined
}

/** `switch` words that select the unnamed account. */
const DEFAULT_ACCOUNT_WORDS = new Set(['default', '-'])

function minutesUntil(expires) {
  if (!expires) return 'unknown'
  return `${Math.round((Number(expires) - Date.now()) / 60000)} min`
}

/**
 * Validate an OAuth browser URL before handing it to the OS launcher so only
 * http(s) URLs without control characters are ever opened.
 * @param {string} raw
 * @returns {string}
 */
export function safeBrowserUrl(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) throw new Error('invalid browser URL')
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`refusing to open non-http(s) URL: ${parsed.protocol}`)
  }
  return parsed.toString()
}

function openBrowser(url) {
  const safe = safeBrowserUrl(url)
  if (process.platform === 'win32') {
    // Invoke ShellExecute via rundll32 instead of `cmd /c start`, which splits
    // unquoted `&` query separators in OAuth URLs and interprets shell operators.
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safe], { stdio: 'ignore', detached: true })
    child.unref()
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [safe], { stdio: 'ignore', detached: true })
    child.unref()
  } else {
    const child = spawn('xdg-open', [safe], { stdio: 'ignore', detached: true })
    child.unref()
  }
}

/** @param {string | undefined} provider */
function requireProvider(provider) {
  if (!provider || !PROVIDERS[provider]) throw new Error(`a provider is required: ${SIGN_IN}\n${USAGE}`)
  return provider
}

/**
 * Account names whose read access to the credential store is too wide: the
 * `Everyone`, local `Users` and `Authenticated Users` principals, in English
 * and German Windows. Compared against the account part of `DOMAIN\name`.
 */
const BROAD_ACCOUNTS = new Set([
  'everyone', 'jeder',
  'users', 'benutzer',
  'authenticated users', 'authentifizierte benutzer'
])

/** @param {string} principal */
function accountOf(principal) {
  return String(principal).split('\\').pop().trim().toLowerCase()
}

/**
 * Read the access-control entries out of `icacls <file>` output. icacls
 * repeats the file path on its first line; passing it in removes that prefix,
 * so every `principal:(rights)` pair parses on its own. Rights flags are
 * language-neutral; only the trailing summary line differs, and it produces no
 * entry.
 *
 * @param {string} output stdout of `icacls <file>`
 * @param {string} [filePath] path icacls prefixes the first line with
 * @returns {{ principal: string, rights: string, denied: boolean }[]}
 */
export function parseIcaclsAcl(output, filePath = '') {
  const text = String(output ?? '')
  const body = filePath && text.startsWith(filePath) ? text.slice(filePath.length) : text
  /** @type {{ principal: string, rights: string, denied: boolean }[]} */
  const entries = []
  for (const line of body.split(/\r?\n/)) {
    for (const match of line.matchAll(/([^()\r\n]+?):((?:\([^()]*\))+)/g)) {
      const principal = match[1].trim()
      if (!principal) continue
      const rights = match[2]
      entries.push({ principal, rights, denied: /\(DENY\)/i.test(rights) })
    }
  }
  return entries
}

/**
 * The icacls call that drops inherited ACEs and leaves full control with one
 * account. Quoted, so a harness home with spaces stays one argument.
 * @param {string} filePath
 * @param {string} [user] account to keep; defaults to the current Windows user
 */
export function aclRepairCommand(filePath, user = process.env.USERNAME || '') {
  const account = user ? `${user}:(F)` : '%USERNAME%:(F)'
  return `icacls "${filePath}" /inheritance:r /grant:r "${account}"`
}

/**
 * Warnings for a credential file whose ACL grants read access to Everyone or
 * the local Users group. An explicit deny for such a principal is not a grant,
 * and unusable output (no ACL, localized noise) yields no warning. Pure, so the
 * doctor check is testable without calling icacls.
 *
 * @param {string} output stdout of `icacls <file>`
 * @param {string} filePath
 * @param {string} [user] account the repair command keeps
 * @returns {string[]}
 */
export function icaclsWarnings(output, filePath, user = process.env.USERNAME || '') {
  const broad = [...new Set(
    parseIcaclsAcl(output, filePath)
      .filter(entry => !entry.denied && BROAD_ACCOUNTS.has(accountOf(entry.principal)))
      .map(entry => entry.principal)
  )]
  if (broad.length === 0) return []
  return [
    `  WARNING: ${filePath} is readable by ${broad.join(', ')}; the grant store should be private to this user`,
    `  fix: ${aclRepairCommand(filePath, user)}`
  ]
}

/**
 * Doctor's ACL lines: the warning and repair command for broad read access,
 * one confirming line for a private file, or a skip note when icacls printed
 * no parseable entry. A silent pass would be indistinguishable from a check
 * that never ran.
 *
 * @param {string} output stdout of `icacls <file>`
 * @param {string} filePath
 * @param {string} [user] account the repair command keeps
 * @returns {string[]}
 */
export function aclStatusLines(output, filePath, user = process.env.USERNAME || '') {
  const warnings = icaclsWarnings(output, filePath, user)
  if (warnings.length > 0) return warnings
  const entries = parseIcaclsAcl(output, filePath).length
  if (entries === 0) return ['  credential ACL: no entries readable; check skipped']
  return [`  credential ACL: private (${entries} entries, no broad read access)`]
}

/**
 * Print the credential file's ACL status. Any failure — no icacls, a missing
 * file, an unreadable ACL — is reported but never fails doctor.
 * @param {string} path
 */
function credentialAclCheck(path) {
  if (process.platform !== 'win32' || !existsSync(path)) return
  try {
    const output = execFileSync('icacls', [path], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    for (const line of aclStatusLines(output, path)) console.log(line)
  } catch (error) {
    console.log(`  ACL check skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Providers that still have a copy in the 0.2–0.4 grant file. */
async function legacyFileProviders() {
  try {
    const parsed = JSON.parse((await readFile(legacyGrantFile(), 'utf8')).replace(/^\uFEFF/, ''))
    return new Set(Object.keys(parsed?.grants || {}))
  } catch {
    return new Set()
  }
}

/**
 * The providers of a list that this build serves. The public edition ships no
 * Claude plan route, so every command that walks or names the credential
 * providers asks the edition, the way the routes and presets do.
 * @param {readonly string[]} providers
 * @param {{ edition?: 'private'|'public' }} [options]
 */
function providersOf(providers, options = {}) {
  return subscriptionProviders(providers, options.edition || BUILD_EDITION)
}

/**
 * Say why a request names no provider of this build.
 * @param {readonly string[]} wanted
 * @param {(message: string) => void} log
 * @returns {number} exit code
 */
function notInBuild(wanted, log) {
  log(notInBuildText(wanted))
  return 1
}

/**
 * @param {{ path: string, records: any, store: import('../lib/credentials.js').GrantStore }} opened
 * @param {{ log?: (message: string) => void, edition?: 'private'|'public' }} [options]
 */
export async function commandStatus({ path, records, store }, options = {}) {
  const log = options.log || ((message) => console.log(message))
  log(`store: ${path}`)
  const inFile = await legacyFileProviders()
  for (const provider of providersOf(CREDENTIAL_PROVIDERS, options)) {
    const grant = await store.read(provider)
    let line = `  ${provider.padEnd(12)} `
    if (!grant) {
      line += 'no grant'
    } else {
      const client = grant.clientId ? 'client id stored' : REFRESH[provider]?.clientId ? 'vendor client id' : 'no client id (refresh will fail)'
      line += `record ${recordKey(provider)}, access expires in ${minutesUntil(grant.expires)}, ${client}`
      if (grant.blocked) line += `, BLOCKED (${grant.blocked.reason})`
    }
    line += accountsSummary(await store.accountsOf(provider))
    const legacy = []
    if (await records.read(legacyRecordKey(provider))) legacy.push(`record ${legacyRecordKey(provider)}`)
    if ((await records.readRef(legacyRefName(provider))) !== undefined) legacy.push(`ref ${legacyRefName(provider)}`)
    if (inFile.has(provider)) legacy.push(legacyGrantFile())
    if (legacy.length) line += `; legacy copy in ${legacy.join(' and ')} (start DSH with Unthrottle or run "migrate" with DSH closed)`
    log(line)
  }
  return 0
}

/**
 * The account count and owners for a status line: slots and labels, never a
 * token. An empty answer for a provider that has only the unnamed account.
 * @param {{ slot: string, label: string, active: boolean }[]} accounts
 */
function accountsSummary(accounts) {
  if (!accounts.some(entry => entry.slot)) return ''
  const names = accounts.map(entry => {
    const owner = entry.slot && entry.label && entry.label !== entry.slot ? ` "${entry.label}"` : ''
    return `${entry.slot || 'default'}${entry.active ? '*' : ''}${owner}`
  })
  return `; ${accounts.length} accounts: ${names.join(', ')}`
}

/**
 * @param {{ store: import('../lib/credentials.js').GrantStore }} opened
 * @param {string|undefined} provider
 * @param {{ log?: (message: string) => void, edition?: 'private'|'public' }} [options]
 * @returns {Promise<number>} exit code
 */
export async function commandTest({ store }, provider, options = {}) {
  const log = options.log || ((message) => console.log(message))
  const module = PROVIDERS[requireProvider(provider)]
  if (!providersOf([provider], options).length) return notInBuild([provider], log)
  const grant = await store.fresh(provider)
  const models = await module.listModels(grant.access)
  log(`${provider}: ${models.length} models`)
  for (const model of models) log(`  ${model.id}${model.name && model.name !== model.id ? `  (${model.name})` : ''}`)
  return 0
}

/**
 * @param {{ path: string, store: Pick<import('../lib/credentials.js').GrantStore, 'read'|'fresh'> }} opened
 * @param {{ log?: (message: string) => void, edition?: 'private'|'public' }} [options]
 * @returns {Promise<number>} exit code
 */
export async function commandDoctor({ path, store }, options = {}) {
  const log = options.log || ((message) => console.log(message))
  log(`store: ${path}`)
  credentialAclCheck(path)
  let bad = 0
  for (const [provider, module] of Object.entries(PROVIDERS).filter(([name]) => providersOf([name], options).length)) {
    let grant = await store.read(provider)
    if (!grant) {
      log(`\n${provider}: no grant`)
      continue
    }
    const needsPair = provider === 'antigravity' && !grant.clientId
    log(`\n${provider}: access expires in ${minutesUntil(grant.expires)}${needsPair ? ', client pair missing' : ''}${grant.blocked ? `, BLOCKED (${grant.blocked.reason})` : ''}`)
    if (needsPair) {
      bad++
      log('  refresh needs clientId/clientSecret of the Antigravity CLI; store them next to the grant')
    }
    if (grant.blocked) {
      bad++
      continue
    }
    try {
      grant = await store.fresh(provider)
      const models = await module.listModels(grant.access)
      log(`  live catalog: ${models.length} models (${models.slice(0, 3).map(model => model.id).join(', ')}${models.length > 3 ? ', …' : ''})`)
    } catch (error) {
      bad++
      log(`  live catalog FAILED: ${error && error.code ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return bad === 0 ? 0 : 1
}

/**
 * Read the Claude plan's usage windows. A subscription reports them on every
 * successful Messages response, so one short request is enough; a 429 means the
 * window is already exhausted and still names the reset in `retry-after`.
 *
 * @param {{ store: import('../lib/credentials.js').GrantStore }} opened
 * @param {string|undefined} provider
 */
async function commandUsage({ store }, provider = CLAUDE.CLIENT_ID ? 'anthropic' : 'xai') {
  const name = provider || 'anthropic'
  if (name !== 'anthropic') {
    console.error('plan usage windows are only reported by the Claude subscription route')
    return 2
  }
  const grant = await store.fresh(name)
  /** @type {Record<string, string> | undefined} */
  let headers
  try {
    for await (const chunk of anthropic.stream({
      access: grant.access,
      model: 'claude-haiku-5-5',
      maxTokens: 2048,
      reasoningEffort: 'low',
      purpose: 'usage-probe',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Antworte mit genau einem Wort: OK' }] }],
      onRateLimit: (found) => { headers = found }
    })) {
      if (chunk.type === 'usage') break
    }
  } catch (error) {
    if (error && error.status === 429) {
      console.log('claude: plan window exhausted (429)')
      if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
        const resetAt = new Date(Date.now() + Number(error.retryAfterMs)).toISOString()
        console.log(`resets: ${resetAt} (in ${Math.round(Number(error.retryAfterMs) / 1000)} s)`)
      }
      if (error.requestId) console.log(`request: ${error.requestId}`)
      return 1
    }
    throw error
  }
  for (const line of formatPlanUsage(parsePlanUsage(headers))) console.log(line)
  return 0
}

/**
 * What `login openai` hands to the SIWC sign-in for one account slot. A
 * returning sign-in reuses the grant's issued client id, host id and retained
 * id token. Without a grant, an earlier attempt whose exchange failed may still
 * have registered; its kept id and host id are reused instead of registering
 * another app. `newRegistration` forgets the kept id first, for a registration
 * removed in ChatGPT's settings.
 *
 * @param {{
 *   store: { read: (provider: string, options?: { slot?: string }) => Promise<any> },
 *   registrations: ReturnType<typeof createRegistrations>,
 *   slot?: string, newRegistration?: boolean, log: (message: string) => void
 * }} input
 */
export async function openaiLoginInput({ store, registrations, slot, newRegistration = false, log }) {
  const existing = await store.read('openai', slot ? { slot } : {})
  if (newRegistration) await registrations.forget(slot)
  const kept = existing?.clientId || newRegistration ? undefined : await registrations.read(slot).catch(() => undefined)
  if (kept) log(`reusing the app registration ${kept.clientId.slice(0, 14)}… from an earlier attempt`)
  return {
    ...(existing && existing.clientId
      ? { existing: { clientId: existing.clientId, idToken: existing.idToken, email: existing.email } }
      : kept ? { existing: { clientId: kept.clientId } } : {}),
    ...(existing?.hostId ? { hostId: existing.hostId } : kept?.hostId ? { hostId: kept.hostId } : {}),
    onRegistered: async (/** @type {string} */ clientId, /** @type {string} */ hostId) => {
      if (!await registrations.remember(slot, { clientId, hostId })) {
        log('the issued client id has an unexpected shape and was not kept; a failed attempt will register anew')
      }
    }
  }
}

/**
 * The real provider sign-in. A test replaces it through `commandLogin`'s
 * `signIn` option, so the command itself never needs the network.
 * @param {string} provider
 * @param {{ store: import('../lib/credentials.js').GrantStore, log: (message: string) => void, newRegistration?: boolean, slot?: string }} context
 */
async function signInLive(provider, { store, log, newRegistration = false, slot }) {
  const timeoutMs = Number(process.env.DSH_ABO_OAUTH_TIMEOUT_MS) || undefined

  if (provider === 'anthropic') {
    // The public build ships without the Claude OAuth client, so this cannot work.
    if (!CLAUDE.CLIENT_ID) throw new Error('this build has no Claude subscription sign-in; use an Anthropic API key instead')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await loginClaude({
        log,
        openBrowser,
        promptCode: () => rl.question('\nPaste code#state (or full callback URL): ')
      })
    } finally {
      rl.close()
    }
  }
  if (provider === 'xai') {
    return loginXai({ ...(timeoutMs ? { timeoutMs } : {}), log, openBrowser })
  }
  if (provider === 'openai') {
    const input = await openaiLoginInput({ store, registrations: createRegistrations(), slot, newRegistration, log })
    return openaiAuth.login({ ...input, ...(timeoutMs ? { timeoutMs } : {}), log, openBrowser })
  }
  const existing = await store.read(provider)
  const client = antigravityAuth.resolveClient(existing)
  log(`client: ${client.clientId.slice(0, 18)}…${client.clientSecret ? ' with secret' : ' without secret'}`)
  return antigravityAuth.login({
    clientId: client.clientId,
    clientSecret: client.clientSecret || undefined,
    ...(timeoutMs ? { timeoutMs } : {}),
    log,
    openBrowser
  })
}

/**
 * @param {{ store: import('../lib/credentials.js').GrantStore }} opened
 * @param {string|undefined} provider
 * @param {{ account?: string, newRegistration?: boolean, log?: (message: string) => void, signIn?: () => Promise<any> }} [options]
 * @returns {Promise<number>} exit code
 */
export async function commandLogin({ store }, provider, options = {}) {
  const log = options.log || ((message) => console.log(message))
  requireProvider(provider)

  /** @type {{ slot: string, label: string } | undefined} */
  let account
  if (options.account !== undefined) {
    account = accountFromName(options.account)
    if (!account) {
      log(`invalid account name "${String(options.account).slice(0, 40)}"; use 1-24 characters of a-z, 0-9 and "-"`)
      return 2
    }
  }

  if (options.newRegistration && provider !== 'openai') {
    log('--new-registration applies to openai only')
    return 2
  }
  const signIn = options.signIn || (() => signInLive(provider, { store, log, newRegistration: Boolean(options.newRegistration), ...(account ? { slot: account.slot } : {}) }))
  const grant = await signIn()

  if (!grant.refresh) {
    throw new Error(`${provider} returned no refresh token; revoke existing app access and retry`)
  }
  const stored = account ? await store.put(provider, grant, account) : await store.put(provider, grant)
  const record = await store.keyOf(provider, account ? account.slot : undefined)
  const where = account ? `${record} (account "${account.label}")` : record
  log(`grant stored as ${where}, access expires ${new Date(stored.expires).toISOString()}`)
  log('next: node bin/login.mjs doctor')
  return 0
}

/**
 * The grant of one account slot, unnamed account included.
 * @param {import('../lib/credentials.js').GrantStore} store
 * @param {string} provider
 * @param {string} slot '' for the unnamed account
 */
async function grantOfSlot(store, provider, slot) {
  const record = await store.records.read(await store.keyOf(provider, slot))
  return record && record.kind === 'grant' ? parseGrant(record.payload) : undefined
}

/**
 * Print every account of one provider (or of all providers) with its label,
 * active marker and access expiry. Labels and slots only, never a token.
 * @param {{ store: import('../lib/credentials.js').GrantStore }} opened
 * @param {string|undefined} provider
 * @param {{ log?: (message: string) => void, edition?: 'private'|'public' }} [options]
 * @returns {Promise<number>} exit code
 */
export async function commandAccounts({ store }, provider, options = {}) {
  const log = options.log || ((message) => console.log(message))
  // This build's own provider list, not just the store's: the public edition
  // ships no Claude plan route, so it has no Claude plan account to list.
  const wanted = provider ? [requireProvider(provider)] : CREDENTIAL_PROVIDERS
  const providers = providersOf(wanted, options)
  if (!providers.length) return notInBuild(wanted, log)
  for (const name of providers) {
    const accounts = await store.accountsOf(name)
    if (!accounts.length) {
      log(`  ${name.padEnd(12)} no accounts`)
      continue
    }
    log(`${name}:`)
    for (const entry of accounts) {
      const grant = await grantOfSlot(store, name, entry.slot)
      const active = entry.active ? '*' : ' '
      const slot = (entry.slot || 'default').padEnd(12)
      const label = (entry.label || entry.slot || 'default').padEnd(16)
      const detail = grant ? `access expires in ${minutesUntil(grant.expires)}` : 'no grant'
      log(`  ${active} ${slot}${label}${detail}`)
    }
  }
  return 0
}

/**
 * Make one account active. `default` and `-` select the unnamed account.
 * @param {{ store: import('../lib/credentials.js').GrantStore }} opened
 * @param {string|undefined} provider
 * @param {string|undefined} slot
 * @param {{ log?: (message: string) => void, edition?: 'private'|'public' }} [options]
 * @returns {Promise<number>} exit code
 */
export async function commandSwitch({ store }, provider, slot, options = {}) {
  const log = options.log || ((message) => console.log(message))
  requireProvider(provider)
  if (!providersOf([provider], options).length) return notInBuild([provider], log)
  const requested = String(slot ?? '').trim()
  let wanted = ''
  if (requested !== '' && !DEFAULT_ACCOUNT_WORDS.has(requested.toLowerCase())) {
    wanted = normalizeSlot(requested)
    if (!wanted) {
      log(`invalid account slot "${requested.slice(0, 40)}"; use "default", "-" or 1-24 characters of a-z, 0-9 and "-"`)
      return 2
    }
  }
  if (!(await store.switchAccount(provider, wanted))) {
    log(`${provider}: no account "${requested || 'default'}" to switch to`)
    return 1
  }
  log(`${provider}: active account ${wanted || 'default'}`)
  return 0
}

async function commandMigrate({ records }) {
  const { moved, dropped } = await migrateRecordScope({ records, providers: CREDENTIAL_PROVIDERS })
  console.log(`moved from ${LEGACY_RECORD_SCOPE}/ to ${RECORD_SCOPE}/: ${moved.length ? moved.join(', ') : 'nothing'}`)
  if (dropped.length) console.log(`superseded ${LEGACY_RECORD_SCOPE}/ records removed: ${dropped.join(', ')}`)
  const { migrated, cleaned } = await migrateLegacyGrants({
    records,
    providers: CREDENTIAL_PROVIDERS,
    legacyFile: legacyGrantFile(),
    log: (message) => console.log(message)
  })
  console.log(`migrated: ${migrated.length ? migrated.join(', ') : 'nothing'}`)
  console.log(`legacy copies removed: ${cleaned.length ? cleaned.join(', ') : 'none'}`)
  return 0
}

/**
 * Whether this file is the process entry point. Both sides are compared as
 * canonical file paths instead of URL text, so a path with spaces or unicode
 * works, a junction or symlinked checkout still counts as this file, and no
 * other script can match by basename. A missing entry (REPL, `-e`) is not main.
 */
function isEntryPoint() {
  if (!process.argv[1]) return false
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    const invoked = realpathSync(resolve(process.argv[1]))
    return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked
  } catch {
    return false
  }
}

const isMain = isEntryPoint()
if (isMain) {
  try {
    const [command = 'status', ...argv] = process.argv.slice(2)
    const { positional, flags } = parseCliArgs(argv)
    const opened = openStore()
    if (command === 'status') process.exitCode = await commandStatus(opened)
    else if (command === 'login') process.exitCode = await commandLogin(opened, positional[0], { account: flags.account, newRegistration: flags.newRegistration })
    else if (command === 'accounts') process.exitCode = await commandAccounts(opened, positional[0])
    else if (command === 'switch') process.exitCode = await commandSwitch(opened, positional[0], positional[1])
    else if (command === 'test') process.exitCode = await commandTest(opened, positional[0])
    else if (command === 'doctor') process.exitCode = await commandDoctor(opened)
    else if (command === 'usage') process.exitCode = await commandUsage(opened, positional[0])
    else if (command === 'migrate') process.exitCode = await commandMigrate(opened)
    else {
      console.error(`unknown command: ${command}`)
      console.error(USAGE)
      process.exitCode = 2
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    if (error instanceof UsageError) console.error(USAGE)
    process.exitCode = error instanceof UsageError ? 2 : 1
  }
}
