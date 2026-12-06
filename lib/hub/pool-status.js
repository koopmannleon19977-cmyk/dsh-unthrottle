/**
 * Pool status file: which member served each pool last and the recent
 * failovers, so `providers.mjs pool` can show it. The harness logger keeps its
 * lines in memory, which leaves a user without a way to see whether the pool
 * switched; this small JSON file is that way.
 *
 * Writes are best effort, serialized and atomic (temp file + rename). The file
 * holds route ids, model ids, error codes and times only, never a key or a
 * message body.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { writeFileAtomic } from '../vendor/dsh-atomic-write.js'

export const MAX_FAILOVERS = 20

/** Where the running plugin records pool activity. */
export function poolStatusPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-pool.json')
}

/** The file 0.8 (still named dsh-abo-providers) wrote; read only until the new one exists. */
export function legacyPoolStatusPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'abo-providers-pool.json')
}

/**
 * @param {{ path?: string, now?: () => number, write?: (path: string, text: string) => Promise<void> }} [options]
 */
export function createPoolStatus(options = {}) {
  const path = options.path || poolStatusPath()
  const now = options.now || Date.now
  /** @type {{ version: 1, pools: Record<string, { servedBy?: string, servedAt?: string, calls: number, failovers: any[] }> }} */
  const state = { version: 1, pools: {} }
  let chain = Promise.resolve()

  const write = options.write || (async (target, text) => {
    // The vendored writer drops its own temp file when the rename fails and
    // retries transient Windows interference; a hand-rolled temp file stayed
    // behind on a home that refuses the write.
    await writeFileAtomic(target, text, { mode: 0o600 })
  })

  const flush = () => {
    const text = `${JSON.stringify(state, null, 2)}\n`
    chain = chain.then(() => write(path, text)).catch(() => {})
    return chain
  }

  /** @param {string} pool */
  const entry = (pool) => {
    if (!state.pools[pool]) state.pools[pool] = { calls: 0, failovers: [] }
    return state.pools[pool]
  }

  return {
    path,
    state,
    /**
     * Record one pool event. Returns whether the serving member changed, which
     * is when a log line is worth writing.
     * @param {string} pool
     * @param {{ type: string, member: { key: string }, failure?: { code: string, status?: number }, cooldownMs?: number, next?: { key: string }, continued?: boolean }} event
     */
    record(pool, event) {
      const current = entry(pool)
      const at = new Date(now()).toISOString()
      if (event.type === 'served') {
        const changed = current.servedBy !== event.member.key
        current.servedBy = event.member.key
        current.servedAt = at
        current.calls += 1
        // Every call updates the time, but only a change of member is written
        // at once; otherwise every tenth call keeps the file roughly current.
        if (changed || current.calls % 10 === 0) void flush()
        return changed
      }
      if (event.type === 'failover') {
        current.failovers.unshift({
          at,
          member: event.member.key,
          code: event.failure?.code || 'UNKNOWN',
          ...(event.failure?.status ? { status: event.failure.status } : {}),
          cooldownS: Math.round((event.cooldownMs || 0) / 1000),
          ...(event.next ? { next: event.next.key } : {}),
          ...(event.continued ? { continued: true } : {})
        })
        current.failovers.length = Math.min(current.failovers.length, MAX_FAILOVERS)
        void flush()
        return true
      }
      return false
    },
    flush
  }
}

/**
 * Read the status file; undefined when there is none yet.
 * @param {string} [path]
 */
export async function readPoolStatus(path) {
  if (path) return readStatusFile(path)
  return (await readStatusFile(poolStatusPath())) || readStatusFile(legacyPoolStatusPath())
}

/** @param {string} path */
async function readStatusFile(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed && typeof parsed === 'object' && parsed.pools ? parsed : undefined
  } catch {
    return undefined
  }
}
