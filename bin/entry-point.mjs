import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Whether the module URL was invoked as the process entry point. Compares
 * canonical paths, so npm/.bin symlinks and Windows case differences work.
 * @param {string} moduleUrl
 */
export function isEntryPoint(moduleUrl) {
  if (!process.argv[1]) return false
  try {
    const self = realpathSync(fileURLToPath(moduleUrl))
    const invoked = realpathSync(resolve(process.argv[1]))
    return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked
  } catch {
    return false
  }
}
