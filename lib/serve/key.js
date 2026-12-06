/**
 * The local serve key. It is generated on first start and kept with the
 * plugin's other state under `$DSH_HOME` (never in `.credentials.yaml`), so the
 * running harness and the serve command do not fight over the credential store.
 * The file is written atomically with mode 0600 and holds the key only.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { writeFileAtomic } from '../vendor/dsh-atomic-write.js'

/** @param {string} [home] */
export function serveKeyPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-serve.json')
}

/** @returns {string} */
export function generateServeKey() {
  return `ut_${randomBytes(24).toString('base64url')}`
}

/**
 * @param {string} path
 * @returns {Promise<string|undefined>}
 */
export async function readServeKey(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return typeof parsed?.key === 'string' && parsed.key ? parsed.key : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {string} path
 * @param {string} key
 * @param {() => number} [now]
 */
export async function writeServeKey(path, key, now = Date.now) {
  // The vendored writer removes its own temp file when the target refuses the
  // rename; a hand-rolled temp file stayed behind on a read-only key path.
  await writeFileAtomic(path, `${JSON.stringify({ version: 1, key, createdAt: new Date(now()).toISOString() }, null, 2)}\n`, {
    mode: 0o600
  })
}

/**
 * The key the server uses. A missing key is generated and written; `rotate`
 * always generates a new one. The caller prints it only when `created` is true.
 *
 * @param {{ path: string, rotate?: boolean, generate?: () => string, now?: () => number }} options
 * @returns {Promise<{ key: string, created: boolean, path: string }>}
 */
export async function ensureServeKey(options) {
  const generate = options.generate || generateServeKey
  const existing = options.rotate ? undefined : await readServeKey(options.path)
  if (existing) return { key: existing, created: false, path: options.path }
  const key = generate()
  await writeServeKey(options.path, key, options.now)
  return { key, created: true, path: options.path }
}

/**
 * Constant-time comparison of a presented key with the stored one.
 * @param {string} expected
 * @param {string} presented
 * @returns {boolean}
 */
export function matchesServeKey(expected, presented) {
  if (typeof expected !== 'string' || typeof presented !== 'string' || !expected || !presented) return false
  const left = Buffer.from(expected)
  const right = Buffer.from(presented)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}
