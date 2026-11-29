/**
 * The CLI's view of the grant store: the same `$DSH_HOME/.credentials.yaml`
 * records the running harness uses, written under the same cross-process lock,
 * so a sign-in or a refresh here reaches the app without a restart and never
 * spends a refresh token the app is about to use.
 */
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { accountsPath, createAccountIndex } from '../lib/accounts.js'
import { GrantStore } from '../lib/credentials.js'
import { createFileRecordBackend } from '../lib/record-file.js'

const require = createRequire(import.meta.url)

/** The harness home the grants belong to. */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Where the harness keeps its credential records and refs. */
export function harnessCredentialsPath() {
  return join(dshHome(), '.credentials.yaml')
}

/** Resolve the `yaml` package from the harness profile that ships it. */
export function loadYaml() {
  const candidates = [
    process.env.DSH_PROFILE_DIR,
    join(dshHome(), 'profiles', 'desktop'),
    join(dshHome(), 'profiles', 'headless'),
    join(homedir(), '.dsh', 'profiles', 'desktop'),
    join(homedir(), '.dsh', 'profiles', 'headless')
  ].filter(Boolean)
  for (const base of candidates) {
    try {
      return require(require.resolve('yaml', { paths: [base] }))
    } catch {
      /* try the next base */
    }
  }
  throw new Error('cannot resolve the "yaml" package; run this from a machine with DeepSeek Harness installed')
}

/** Where the harness keeps the named-account index. */
export function harnessAccountsPath() {
  return accountsPath(dshHome())
}

/** Open the account index the running harness and this CLI share. */
export function openAccounts() {
  return createAccountIndex(harnessAccountsPath())
}

/** Open the grant store over the harness credentials document. */
export function openStore() {
  const path = harnessCredentialsPath()
  const records = createFileRecordBackend({ path, yaml: loadYaml() })
  const accounts = openAccounts()
  return { path, records, accounts, store: new GrantStore({ records, accounts }) }
}
