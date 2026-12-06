/**
 * A loopback port the client will accept.
 *
 * A client refuses the URL standard's bad-port list before it opens a socket:
 * 2049, 3659, 4045, 5060, 6000, 6665-6669, 6679, 6697, 10080, and everything
 * below 1024. The list ends at 10080. Windows hands out dynamic TCP ports from
 * 1024 upward on this host (`netsh int ipv4 show dynamicport tcp`: start 1024),
 * so a server bound to port 0 can be given a listed one: it listens, and every
 * request to it fails by the port alone, without a connection attempt. A
 * browser refuses the same list for a loopback redirect (ERR_UNSAFE_PORT).
 *
 * So every server this package starts on port 0 asks for its port here, and the
 * walk keeps it above the list: the bench fakes, the serve gateway, the OAuth
 * callback listener and the suite's own test servers.
 */

/** The highest port a client refuses, and therefore the last port that is never handed out. */
export const REFUSED_PORT_MAX = 10_080

/** First and last port the default walk hands out: above the refused list, below the usual services. */
export const PORT_FIRST = 20_000
export const PORT_LAST = 60_000

/**
 * The walk starts at a per-process offset, so parallel suites and a re-run after
 * a crash do not all ask for the same ports; a port another process holds is
 * skipped by the walk itself.
 */
let nextPort = PORT_FIRST + (process.pid % (PORT_LAST - PORT_FIRST))

/**
 * One port per call, until the range is used up; the next call after PORT_LAST
 * starts the range over. Exported with its bounds because the walk is the rule
 * this module states: every port it hands out is one the client accepts, and it
 * never leaves its range.
 * @returns {Generator<number>}
 */
export function* fetchSafePorts() {
  for (let count = 0; count <= PORT_LAST - PORT_FIRST; count += 1) {
    const port = nextPort
    nextPort = nextPort >= PORT_LAST ? PORT_FIRST : nextPort + 1
    yield port
  }
}

/**
 * Bind exactly this port, or reject with the bind error.
 * @param {import('node:net').Server} server
 * @param {string} host
 * @param {number} port
 * @returns {Promise<void>}
 */
export function bindPort(server, host, port) {
  return new Promise((resolve, reject) => {
    /** @param {any} error */
    const failed = (error) => {
      server.off('listening', listening)
      reject(error)
    }
    const listening = () => {
      server.off('error', failed)
      resolve(undefined)
    }
    server.once('error', failed)
    server.once('listening', listening)
    server.listen(port, host)
  })
}

/**
 * Bind `server` on a loopback port the client accepts.
 *
 * A port on the refused list is never bound. A port another process holds, one
 * still in TIME_WAIT or one this host reserves (Hyper-V excludes ranges) is
 * skipped and the walk moves on; when no candidate is left, the error names the
 * ports it walked past and why. `ports` replaces the walk, which is how a test
 * reaches both rules without owning a port.
 *
 * @param {import('node:net').Server} server
 * @param {{ host?: string, ports?: Iterable<number> }} [options]
 * @returns {Promise<number>} the bound port
 */
export async function listenFetchSafe(server, options = {}) {
  const host = options.host ?? '127.0.0.1'
  /** Candidate ports the rule would not bind, in walk order. */
  const refused = []
  /** The codes a skip is made of; anything else is this host failing, not a busy port. */
  const busy = new Set()
  for (const port of options.ports ?? fetchSafePorts()) {
    if (!Number.isInteger(port) || port <= REFUSED_PORT_MAX) {
      refused.push(String(port))
      continue
    }
    try {
      await bindPort(server, host, port)
      return port
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code || '')
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
      busy.add(code)
    }
  }
  const detail = [
    ...(refused.length ? [`refused ${refused.slice(0, 8).join(', ')}${refused.length > 8 ? ', …' : ''}`] : []),
    ...busy
  ]
  throw new Error(`no loopback port the client accepts${detail.length ? ` (${detail.join('; ')})` : ''}`)
}
