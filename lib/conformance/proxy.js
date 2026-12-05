/**
 * The cutting proxy of the conformance check.
 *
 * An operator points one pool member at this proxy; the proxy forwards every
 * request to the real upstream (which may be remote) and, on the way back,
 * parses the SSE frames and destroys the upstream and the downstream socket at
 * a named point of the answer. The router then sees an ordinary transport cut
 * on that member and has to continue the turn on the next one.
 *
 * It binds loopback only and keeps no prompt or answer text: a request body is
 * piped through unread (except for a configured model override, held in memory
 * for that one request), a frame is parsed and forwarded, and only counters
 * survive. Answers the proxy cannot parse as a stream (an error body, a model
 * list) pass through untouched.
 */

import http from 'node:http'
import https from 'node:https'
import { StringDecoder } from 'node:string_decoder'

import { CUT_POINTS } from '../bench/scenario.js'

/** Characters of thinking or text delivered before a `mid-thinking` or `mid-text` cut. */
export const DEFAULT_CHARS = 12
/** Characters of a tool call's JSON delivered before a `mid-tool-json` or `mid-second-tool` cut. */
export const DEFAULT_TOOL_CHARS = 8
/** Pause between the last forwarded frame and the destroy, so the client drains the frames it is about to lose. */
export const DEFAULT_SETTLE_MS = 20
/** A request body is held in memory only for a model override, and only up to this size. */
export const MAX_REWRITE_BYTES = 32 * 1024 * 1024

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const FRAME_END = /\r?\n\r?\n/

/**
 * Whether a host names this machine's loopback interface.
 * @param {unknown} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  const value = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  return value === 'localhost' || value === '::1' || /^127(\.\d{1,3}){3}$/.test(value)
}

/**
 * What one SSE frame says about the answer: how many characters of thinking,
 * text or tool JSON it carries and whether it opens or closes a tool call. Both
 * wire formats are read: Anthropic Messages and OpenAI chat completions.
 *
 * @param {any} payload parsed `data:` JSON of one frame
 * @param {{ blocks: Map<number, number>, tools: Map<number, number>, nextTool: number, openTool: number | undefined }} state
 * @returns {{ thinking: number, text: number, toolJson: Array<{ tool: number, chars: number }>, toolStop: number | undefined, cutBefore: boolean }}
 */
export function classifyFrame(payload, state) {
  /** @type {{ thinking: number, text: number, toolJson: Array<{ tool: number, chars: number }>, toolStop: number | undefined, cutBefore: boolean }} */
  const event = { thinking: 0, text: 0, toolJson: [], toolStop: undefined, cutBefore: false }
  if (!payload || typeof payload !== 'object') return event
  if (payload.type === 'content_block_start') {
    if (payload.content_block?.type === 'tool_use') state.blocks.set(payload.index, state.nextTool++)
    return event
  }
  if (payload.type === 'content_block_delta') {
    const delta = payload.delta || {}
    if (delta.type === 'thinking_delta') event.thinking = String(delta.thinking ?? '').length
    else if (delta.type === 'text_delta') event.text = String(delta.text ?? '').length
    else if (delta.type === 'input_json_delta' && state.blocks.has(payload.index)) {
      event.toolJson.push({ tool: /** @type {number} */ (state.blocks.get(payload.index)), chars: String(delta.partial_json ?? '').length })
    }
    return event
  }
  if (payload.type === 'content_block_stop') {
    if (state.blocks.has(payload.index)) event.toolStop = state.blocks.get(payload.index)
    return event
  }
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
  if (!choice) return event
  const delta = choice.delta || {}
  const reasoning = delta.reasoning_content ?? delta.reasoning
  if (typeof reasoning === 'string') event.thinking = reasoning.length
  if (typeof delta.content === 'string') event.text = delta.content.length
  for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
    if (!state.tools.has(call.index)) {
      // The chat format has no block end: a call is complete when the next one
      // opens or the choice finishes.
      if (state.openTool !== undefined) {
        event.toolStop = state.openTool
        event.cutBefore = true
      }
      state.tools.set(call.index, state.nextTool++)
      state.openTool = state.tools.get(call.index)
    }
    event.toolJson.push({ tool: /** @type {number} */ (state.tools.get(call.index)), chars: String(call.function?.arguments ?? '').length })
  }
  if (choice.finish_reason && state.openTool !== undefined) {
    event.toolStop = state.openTool
    state.openTool = undefined
    event.cutBefore = true
  }
  return event
}

/**
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {{ drop?: readonly string[] }} [options]
 * @returns {Record<string, string | string[]>}
 */
function forwardable(headers, options = {}) {
  /** @type {Record<string, string | string[]>} */
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || options.drop?.includes(name)) continue
    out[name] = value
  }
  return out
}

/**
 * Start a cutting proxy on a loopback port.
 *
 * @param {{
 *   target: string,
 *   cutPoint: string,
 *   key?: string,
 *   model?: string,
 *   chars?: number,
 *   toolChars?: number,
 *   settleMs?: number,
 *   listenHost?: string
 * }} options `target` is the upstream base URL (http or https, remote is fine);
 *   `key` replaces the credential the member sends; `model` replaces the
 *   request's model id; `chars` and `toolChars` set how much of the answer
 *   passes before the cut
 * @returns {Promise<{ url: string, close: () => Promise<void>, stats: () => { requests: number, cuts: number, passthrough: number } }>}
 */
export async function createCutProxy(options) {
  const listenHost = options.listenHost ?? '127.0.0.1'
  if (!isLoopbackHost(listenHost)) {
    throw new Error(`the cut proxy binds loopback only, refused ${JSON.stringify(String(listenHost).slice(0, 64))}`)
  }
  if (!CUT_POINTS.includes(options.cutPoint)) {
    throw new Error(`unknown cut point ${JSON.stringify(String(options.cutPoint).slice(0, 64))}; known: ${CUT_POINTS.join(', ')}`)
  }
  let base
  try {
    base = new URL(options.target)
  } catch {
    throw new Error('the upstream target is not a URL')
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('the upstream target must be an http or https URL')
  if (base.username || base.password) throw new Error('the upstream target must not carry credentials; pass --key instead')
  const transport = base.protocol === 'https:' ? https : http
  const basePath = base.pathname.replace(/\/+$/, '')
  const chars = options.chars ?? DEFAULT_CHARS
  const toolChars = options.toolChars ?? DEFAULT_TOOL_CHARS
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  const cutPoint = options.cutPoint
  // Only requests that can actually be cut count for two-cuts: a 429 or a
  // non-SSE answer goes through whole.
  const stats = { requests: 0, cuts: 0, passthrough: 0 }
  /** How many SSE answers an upstream has begun; a 429 or a JSON answer does not count. */
  let streams = 0

  /**
   * @param {http.IncomingMessage} request
   * @param {http.ServerResponse} response
   */
  function handle(request, response) {
    response.on('error', () => {})
    request.on('error', () => {})
    let hostName = ''
    try {
      hostName = new URL(`http://${request.headers.host ?? ''}`).hostname
    } catch {
      hostName = ''
    }
    if (!isLoopbackHost(hostName)) {
      response.writeHead(421, { 'content-type': 'application/json', connection: 'close' })
      response.end('{"error":{"message":"the cut proxy answers loopback hosts only"}}')
      return
    }
    if (!request.url?.startsWith('/')) {
      response.writeHead(400, { 'content-type': 'application/json', connection: 'close' })
      response.end('{"error":{"message":"bad request target"}}')
      return
    }
    stats.requests += 1
    // Every request is cut, except that two-cuts cuts the first two only.
    const path = `${basePath}${request.url}`
    const headers = forwardable(request.headers, { drop: ['host', 'accept-encoding', ...(options.model ? ['content-length'] : [])] })
    headers['accept-encoding'] = 'identity'
    if (options.key) {
      const named = ['x-api-key', 'authorization', 'api-key'].find(name => name in headers)
      const header = named ?? (/\/messages(\?|$)/.test(request.url) ? 'x-api-key' : 'authorization')
      headers[header] = header === 'authorization' ? `Bearer ${options.key}` : options.key
    }

    const upstream = transport.request({
      protocol: base.protocol,
      hostname: base.hostname.replace(/^\[|\]$/g, ''),
      port: base.port || undefined,
      method: request.method,
      path,
      headers
    })
    response.on('close', () => {
      if (!response.writableFinished) upstream.destroy()
    })
    upstream.on('error', () => {
      if (response.destroyed) return
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(502, { 'content-type': 'application/json', connection: 'close' })
      response.end('{"error":{"message":"the cut proxy could not reach the upstream"}}')
    })
    upstream.on('response', answer => {
      const streaming = /text\/event-stream/i.test(String(answer.headers['content-type'] ?? ''))
      // For two-cuts, only the first two cuttable answers are cut.
      if (streaming) streams += 1
      const cutThis = cutPoint !== 'two-cuts' || streams <= 2
      const head = forwardable(answer.headers, { drop: ['content-length'] })
      if (!streaming || !cutThis) {
        stats.passthrough += 1
        response.writeHead(answer.statusCode ?? 502, head)
        // An upstream that dies mid body must end the client answer, not leave
        // it open.
        const end = () => {
          if (!response.writableEnded) response.destroy()
        }
        answer.on('aborted', end)
        answer.on('error', end)
        answer.on('close', end)
        answer.pipe(response)
        return
      }
      relay(answer, response, upstream, head)
    })

    if (options.model) {
      const parts = []
      let size = 0
      request.on('data', part => {
        size += part.length
        if (size > MAX_REWRITE_BYTES) {
          request.destroy()
          upstream.destroy()
          return
        }
        parts.push(part)
      })
      request.on('end', () => {
        const raw = Buffer.concat(parts)
        let body = raw
        try {
          const parsed = JSON.parse(raw.toString('utf8'))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = Buffer.from(JSON.stringify({ ...parsed, model: options.model }))
        } catch {
          body = raw
        }
        upstream.setHeader('content-length', body.length)
        upstream.end(body)
      })
    } else {
      request.pipe(upstream)
    }
  }

  /**
   * Forward the frames of one streamed answer and cut at the named point.
   * @param {http.IncomingMessage} answer
   * @param {http.ServerResponse} response
   * @param {http.ClientRequest} upstream
   * @param {Record<string, string | string[]>} head
   */
  function relay(answer, response, upstream, head) {
    const decoder = new StringDecoder('utf8')
    const state = { blocks: new Map(), tools: new Map(), nextTool: 0, openTool: /** @type {number | undefined} */ (undefined) }
    const seen = { thinking: 0, text: 0, tools: /** @type {Map<number, number>} */ (new Map()) }
    let pending = ''
    let ended = false

    /**
     * @param {string} written frames to deliver before the destroy
     */
    function cut(written) {
      if (ended) return
      ended = true
      stats.cuts += 1
      answer.destroy()
      upstream.destroy()
      if (!written) {
        response.destroy()
        return
      }
      if (!response.headersSent) response.writeHead(answer.statusCode ?? 200, head)
      response.write(written, () => {
        setTimeout(() => response.destroy(), settleMs).unref?.()
      })
    }

    if (cutPoint === 'before-first-byte') {
      cut('')
      return
    }

    /**
     * Whether this frame reaches the cut point, and on which side of it the cut falls.
     * @param {ReturnType<typeof classifyFrame>} event
     * @returns {'before' | 'after' | undefined}
     */
    function reaches(event) {
      seen.thinking += event.thinking
      seen.text += event.text
      for (const part of event.toolJson) seen.tools.set(part.tool, (seen.tools.get(part.tool) ?? 0) + part.chars)
      if (cutPoint === 'mid-thinking') return seen.thinking >= chars ? 'after' : undefined
      if (cutPoint === 'mid-text' || cutPoint === 'two-cuts') return seen.text >= chars ? 'after' : undefined
      if (cutPoint === 'mid-tool-json') return (seen.tools.get(0) ?? 0) >= toolChars ? 'after' : undefined
      if (cutPoint === 'mid-second-tool') return (seen.tools.get(1) ?? 0) >= toolChars ? 'after' : undefined
      // after-tool-call: the first call's last frame is behind us
      if (event.toolStop === 0) return event.cutBefore ? 'before' : 'after'
      return undefined
    }

    /**
     * Forward whole frames from the pending text; returns true once the answer was cut.
     * @param {boolean} final the upstream ended, so the rest is a last frame
     */
    function drain(final) {
      let out = ''
      for (;;) {
        const match = FRAME_END.exec(pending)
        if (!match && !(final && pending)) break
        const end = match ? match.index + match[0].length : pending.length
        const frame = pending.slice(0, end)
        pending = pending.slice(end)
        let event
        try {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
          event = classifyFrame(data && data !== '[DONE]' ? JSON.parse(data) : undefined, state)
        } catch {
          event = classifyFrame(undefined, state)
        }
        const side = reaches(event)
        if (side === 'before') {
          cut(out)
          return true
        }
        out += frame
        if (side === 'after') {
          cut(out)
          return true
        }
      }
      if (out) {
        if (!response.headersSent) response.writeHead(answer.statusCode ?? 200, head)
        response.write(out)
      }
      return false
    }

    answer.on('data', part => {
      if (ended) return
      pending += decoder.write(part)
      drain(false)
    })
    answer.on('end', () => {
      if (ended) return
      pending += decoder.end()
      if (drain(true)) return
      ended = true
      if (!response.headersSent) response.writeHead(answer.statusCode ?? 200, head)
      response.end()
    })
    answer.on('error', () => {
      if (!ended) response.destroy()
    })
    answer.on('aborted', () => {
      if (!ended) response.destroy()
    })
  }

  const server = http.createServer((request, response) => {
    try {
      handle(request, response)
    } catch {
      response.destroy()
    }
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, listenHost, () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address
  return {
    url: `http://${host}:${address.port}`,
    stats: () => ({ ...stats }),
    async close() {
      const done = new Promise(resolve => server.close(() => resolve(undefined)))
      server.closeAllConnections?.()
      await done
    }
  }
}
