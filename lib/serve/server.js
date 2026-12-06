/**
 * `unthrottle serve`: a loopback HTTP gateway in front of the same HubAdapter
 * and failover pool the DSH plugin uses. It exposes the Anthropic Messages and
 * OpenAI chat-completions wire formats, so a local client gets pools, failover
 * and mid-stream continuation without knowing about them.
 *
 * The server only translates. `hub.stream()` already produced the final,
 * continuation-aware answer; the encoders in `encode.js` speak it in the
 * client's format. Errors before the first byte are the client's JSON error;
 * errors after it are that format's own error event, never a truncated frame.
 */

import { createServer } from 'node:http'

import { bindPort, listenFetchSafe } from '../loopback-port.js'
import { decodeAnthropicRequest, decodeOpenAIRequest, estimateTokens, selectRoute } from './decode.js'
import {
  AnthropicStreamEncoder, ChatStreamEncoder, SSE_DONE, anthropicErrorType, openaiErrorType,
  assembleAnthropic, assembleChat, sseEvent
} from './encode.js'
import { matchesServeKey } from './key.js'
import { ResponsesStreamEncoder, assembleResponse, decodeResponsesRequest } from './responses.js'

export const DEFAULT_PORT = 8787
export const DEFAULT_PING_MS = 10_000
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024
/** How long close() waits for aborted handlers to book their call before it resolves anyway. */
export const DEFAULT_CLOSE_GRACE_MS = 5_000

/** @param {string} host */
export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/**
 * @param {string} host
 * @param {boolean} [allowRemote]
 */
export function assertBindHost(host, allowRemote = false) {
  if (!isLoopbackHost(host) && !allowRemote) {
    throw new Error(`refusing to bind ${host}: serve is loopback only (use --allow-remote to override)`)
  }
}

/**
 * @param {any} error
 * @returns {{ code: string, message: string, status?: number, overload?: boolean }}
 */
export function failureOf(error) {
  const failure = error && typeof error === 'object' && error.failure && typeof error.failure === 'object'
    ? error.failure
    : error
  return {
    code: typeof failure?.code === 'string' && failure.code ? failure.code : 'SERVER',
    message: typeof failure?.message === 'string' && failure.message
      ? failure.message
      : (error instanceof Error ? error.message : String(error)),
    ...(Number.isInteger(failure?.status) ? { status: failure.status } : {}),
    ...(failure?.overload === true ? { overload: true } : {})
  }
}

/**
 * @param {any} failure
 * @returns {number}
 */
export function statusForFailure(failure) {
  const code = String(failure?.code || '')
  if (code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'NO_CREDENTIAL') return 401
  if (code === 'RATE_LIMIT' || code === 'QUOTA') return 429
  if (code === 'UNSUPPORTED' || code === 'MALFORMED_REQUEST' || code === 'MALFORMED_RESPONSE') return 400
  if (code === 'NO_ADAPTER') return 404
  if (code === 'TIMEOUT') return 504
  if (code === 'SERVER' || code === 'TRANSPORT' || code === 'EMPTY_RESPONSE') return 502
  if (Number.isInteger(failure?.status) && failure.status >= 400 && failure.status <= 599) return failure.status
  return 500
}

/**
 * @param {any} response
 * @param {string} protocol
 * @param {number} status
 * @param {any} failure
 */
function sendError(response, protocol, status, failure) {
  if (response.writableEnded) return
  const message = String(failure?.message || 'upstream failure')
  const body = protocol === 'anthropic'
    ? { type: 'error', error: { type: anthropicErrorType(failure), message } }
    : { error: { message, type: openaiErrorType(failure), code: String(failure?.code || 'server_error') } }
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

/** @param {any} request @param {number} [maxBytes] */
function readBody(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    request.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        settled = true
        // Drain instead of destroying the request: the handler still owes the
        // client the 400 in its own format.
        request.resume()
        reject(Object.assign(new Error(`request body is larger than ${maxBytes} bytes`), { code: 'UNSUPPORTED' }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', error => {
      if (!settled) reject(error)
    })
  })
}

/**
 * @param {string} protocol
 * @param {any} body
 * @param {{ defaultPool: { provider: string, model: string } }} options
 */
function decode(protocol, body, options) {
  if (protocol === 'anthropic') return decodeAnthropicRequest(body, '/v1/messages', options)
  if (protocol === 'responses') return decodeResponsesRequest(body, options)
  return decodeOpenAIRequest(body, '/v1/chat/completions', options)
}

/**
 * @param {any} hub
 * @param {any} request
 * @param {{ provider: string, model: string }} route
 * @param {AbortSignal} signal
 * @param {Record<string, string>} [headers] the client's anthropic-* headers
 */
function hubStream(hub, request, route, signal, headers = {}, meta = {}) {
  return hub.stream({
    provider: route.provider,
    model: route.model,
    ...(meta.client ? { client: meta.client } : {}),
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    ...(request.system ? { system: request.system } : {}),
    messages: request.messages,
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.stop ? { stop: request.stop } : {}),
    ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    signal
  })
}

/**
 * The two Anthropic protocol headers a relay may forward unchanged. Anything
 * else, in particular authorization and cookie headers, stays with the serve
 * request and never reaches a member.
 * @param {any} request
 * @returns {Record<string, string>}
 */
function forwardedHeaders(request) {
  /** @type {Record<string, string>} */
  const headers = {}
  for (const name of ['anthropic-beta', 'anthropic-version']) {
    const value = request.headers?.[name]
    if (typeof value === 'string' && value) headers[name] = value
  }
  return headers
}

/**
 * Build the HTTP server. `models` is the list the CLI can serve (or a function
 * returning it); `hub` only has to expose `stream`, so a test can inject a fake.
 *
 * @param {{
 *   hub: any,
 *   key: string,
 *   defaultPool?: { provider: string, model: string },
 *   models?: any[] | (() => any[] | Promise<any[]>),
 *   port?: number,
 *   host?: string,
 *   allowRemote?: boolean,
 *   pingMs?: number,
 *   closeGraceMs?: number,
 *   maxBodyBytes?: number,
 *   now?: () => number
 * }} options
 */
export function createServeServer(options) {
  const hub = options.hub
  const key = options.key
  const defaultPool = options.defaultPool || { provider: 'pool', model: 'auto' }
  const pingMs = Number.isFinite(options.pingMs) ? options.pingMs : DEFAULT_PING_MS
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes) ? options.maxBodyBytes : DEFAULT_MAX_BODY_BYTES
  const now = options.now || Date.now
  const host = options.host || '127.0.0.1'
  const allowRemote = options.allowRemote === true
  const port = Number.isInteger(options.port) ? options.port : DEFAULT_PORT
  const closeGraceMs = Number.isFinite(options.closeGraceMs) ? Math.max(0, options.closeGraceMs) : DEFAULT_CLOSE_GRACE_MS

  async function modelList() {
    if (typeof options.models === 'function') return await options.models()
    return Array.isArray(options.models) ? options.models : []
  }

  /** @param {any} request */
  function authorized(request) {
    const header = request.headers?.authorization
    const bearer = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header)?.[1] : undefined
    const apiKey = request.headers?.['x-api-key']
    const presented = typeof bearer === 'string' ? bearer.trim() : typeof apiKey === 'string' ? apiKey.trim() : ''
    return matchesServeKey(key, presented)
  }

  /**
   * @param {any} request
   * @param {any} response
   * @param {string} protocol
   * @param {any} body
   */
  async function run(request, response, protocol, body) {
    const decoded = /** @type {any} */ (decode(protocol, body, { defaultPool }))
    if (decoded.previousResponseId) {
      return sendError(response, protocol, 400, {
        code: 'UNSUPPORTED',
        message: 'previous_response_id is not supported: serve keeps no conversation state, so send the full input each request'
      })
    }
    const route = selectRoute(decoded.requestedModel, defaultPool)
    const controller = new AbortController()
    response.on('close', () => controller.abort())
    const encodeModel = decoded.requestedModel || `${route.provider}/${route.model}`
    const streaming = decoded.stream === true
    const headers = forwardedHeaders(request)
    const client = protocol === 'anthropic' ? 'serve:messages' : protocol === 'responses' ? 'serve:responses' : 'serve:openai'
    const rawSession = request.headers?.['x-unthrottle-session']
    const sessionId = typeof rawSession === 'string' && /^[A-Za-z0-9_.:@/-]{1,160}$/.test(rawSession) ? rawSession : undefined
    const meta = { client, ...(sessionId ? { sessionId } : {}) }
    if (!streaming) {
      /** @type {any[]} */
      const chunks = []
      try {
        for await (const chunk of hubStream(hub, decoded, route, controller.signal, headers, meta)) chunks.push(chunk)
      } catch (error) {
        if (controller.signal.aborted) return
        const failure = failureOf(error)
        return sendError(response, protocol, statusForFailure(failure), failure)
      }
      const failed = chunks.find(chunk => chunk?.type === 'finish' && chunk.reason?.kind === 'error')
      if (failed) {
        const failure = failureOf({ failure: failed.reason.failure })
        return sendError(response, protocol, statusForFailure(failure), failure)
      }
      const answer = protocol === 'anthropic'
        ? assembleAnthropic(chunks, { model: encodeModel })
        : protocol === 'responses'
          ? assembleResponse(chunks, { model: encodeModel })
          : assembleChat(chunks, { model: encodeModel, created: Math.floor(now() / 1000) })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(answer))
      return
    }
    const encoder = protocol === 'anthropic'
      ? new AnthropicStreamEncoder({ model: encodeModel })
      : protocol === 'responses'
        ? new ResponsesStreamEncoder({ model: encodeModel })
        : new ChatStreamEncoder({ model: encodeModel, created: Math.floor(now() / 1000), includeUsage: decoded.includeUsage })
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let pingTimer
    let started = false
    const clearPing = () => {
      if (pingTimer) clearTimeout(pingTimer)
      pingTimer = undefined
    }
    const armPing = () => {
      if (protocol !== 'anthropic' || !(pingMs > 0) || response.writableEnded) return
      clearPing()
      pingTimer = setTimeout(() => {
        if (response.writableEnded) return
        response.write(sseEvent('ping', { type: 'ping' }))
        armPing()
      }, pingMs)
      pingTimer.unref?.()
    }
    const begin = () => {
      if (started) return
      started = true
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      })
      for (const frame of encoder.start()) response.write(frame)
      armPing()
    }
    try {
      for await (const chunk of hubStream(hub, decoded, route, controller.signal, headers, meta)) {
        if (!started && chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
          const failure = failureOf({ failure: chunk.reason.failure })
          return sendError(response, protocol, statusForFailure(failure), failure)
        }
        begin()
        for (const frame of encoder.chunk(chunk)) {
          response.write(frame)
          armPing()
        }
      }
      begin()
      for (const frame of encoder.end()) response.write(frame)
      clearPing()
      response.end()
    } catch (error) {
      clearPing()
      if (controller.signal.aborted) return
      const failure = failureOf(error)
      if (!started) {
        sendError(response, protocol, statusForFailure(failure), failure)
        return
      }
      for (const frame of encoder.error(failure)) response.write(frame)
      response.end()
    }
  }

  async function handler(request, response) {
    response.on('error', () => {})
    const url = new URL(request.url || '/', `http://${host}`)
    const protocol = url.pathname.startsWith('/v1/messages')
      ? 'anthropic'
      : url.pathname === '/v1/responses' ? 'responses' : 'openai'
    if (request.method === 'HEAD' && url.pathname === '/api/hello') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end()
      return
    }
    if (!authorized(request)) {
      return sendError(response, protocol, 401, { code: 'AUTH', message: 'invalid or missing serve key' })
    }
    if (request.method === 'GET' && url.pathname === '/v1/models') {
      const list = await modelList()
      const created = Math.floor(now() / 1000)
      const data = list.map(model => ({
        id: String(model.id),
        object: 'model',
        type: 'model',
        created,
        created_at: new Date(created * 1000).toISOString(),
        display_name: String(model.name || model.id),
        owned_by: String(model.provider || 'unthrottle')
      }))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        object: 'list',
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data[data.length - 1]?.id ?? null
      }))
      return
    }
    const isAnthropic = request.method === 'POST' && url.pathname === '/v1/messages'
    const isCount = request.method === 'POST' && url.pathname === '/v1/messages/count_tokens'
    const isChat = request.method === 'POST' && url.pathname === '/v1/chat/completions'
    const isResponses = request.method === 'POST' && url.pathname === '/v1/responses'
    if (!isAnthropic && !isCount && !isChat && !isResponses) {
      return sendError(response, protocol, 404, { code: 'NO_ADAPTER', message: `no route for ${request.method} ${url.pathname}` })
    }
    let body
    try {
      const raw = await readBody(request, maxBodyBytes)
      body = JSON.parse(raw || '{}')
    } catch (error) {
      const failure = failureOf(error)
      failure.code = 'MALFORMED_REQUEST'
      return sendError(response, protocol, 400, failure)
    }
    if (isCount) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ input_tokens: estimateTokens(body) }))
      return
    }
    await run(request, response, isAnthropic ? 'anthropic' : isResponses ? 'responses' : 'openai', body)
  }

  /** @type {Set<Promise<void>>} the handlers that have not settled; close() waits for them */
  const running = new Set()
  const server = createServer((request, response) => {
    const settled = handler(request, response).catch(error => {
      try {
        sendError(response, 'openai', 500, failureOf(error))
      } catch {
        response.destroy()
      }
    }).finally(() => { running.delete(settled) })
    running.add(settled)
  })
  server.on('clientError', (_error, socket) => socket.destroy())

  return {
    server,
    host,
    port,
    /**
     * Bind, refusing a non-loopback host unless it was allowed. Port 0 asks the
     * shared walk for a port the client accepts (see ../loopback-port.js), so the
     * URL this returns is one a client can open.
     * @returns {Promise<{ host: string, port: number, url: string }>}
     */
    async listen() {
      assertBindHost(host, allowRemote)
      let boundPort = port
      if (port === 0) boundPort = await listenFetchSafe(server, { host })
      else await bindPort(server, host, port)
      const address = server.address()
      const bound = typeof address === 'object' && address ? address.port : boundPort
      return { host, port: bound, url: `http://${host}:${bound}` }
    },
    /**
     * Stop listening, abort running requests, and wait for their handlers to
     * settle, at most `closeGraceMs`. An aborted request books its call in the
     * hub's finally, after the abort has unwound, so a caller that writes the
     * meter once close() resolves would otherwise run before that booking. A
     * handler that ignores the abort cannot hold the exit longer than the grace.
     *
     * `closeGraceMs` bounds only the wait for the running handlers. The socket
     * close and the abort it triggers happen before it. The timer stays ref'd
     * for the case where a handler ignores the abort and holds no handle of its
     * own: the loop is empty then, and an unref'd timer would let Node exit
     * before close() resolves, so the caller would never write its meter.
     */
    async close() {
      const done = new Promise(resolve => server.close(() => resolve(undefined)))
      server.closeAllConnections?.()
      await done
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let timer
      const grace = new Promise(resolve => {
        timer = setTimeout(resolve, closeGraceMs)
      })
      await Promise.race([Promise.allSettled([...running]), grace])
      clearTimeout(timer)
    }
  }
}
