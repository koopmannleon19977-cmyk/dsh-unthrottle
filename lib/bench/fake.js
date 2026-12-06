/**
 * Loopback fake providers for the continuation bench.
 *
 * Each fake is one pool member: a `node:http` server on 127.0.0.1:0 that speaks
 * a real wire protocol (Anthropic Messages SSE or OpenAI chat-completions SSE)
 * and answers from the scenario's reference script. It reads the incoming
 * request like a real model would:
 *
 * - a fresh request gets the whole reference answer (thinking, text, tool
 *   calls);
 * - a continuation request (the partial assistant answer plus the continue
 *   note) gets the rest of the reference text from that point, with an optional
 *   repeated tail at the seam, and all reference tool calls.
 *
 * The fake can cut its own socket at a named point. The cut is applied at an
 * SSE frame boundary so the harness has seen a deterministic prefix; the
 * socket is then destroyed, so the protocol parser sees a transport failure
 * after output, which is the condition the pool's continuation handles.
 *
 * The bench runner gates every cut (`gateCuts`): the socket is destroyed only
 * after the client has pulled the pre-cut bytes (`noteConsumed`). fetch drops
 * body bytes still queued when the connection fails, so a reader slowed by CPU
 * load would otherwise see an earlier cut than the scenario names.
 */

import http from 'node:http'

import { CONTINUE_NOTE } from '../hub/continuation.js'

/** The bench prompt size the fakes report as input usage. */
const BENCH_PROMPT_TOKENS = 128
import { REGENERATION_INSTRUCTION } from '../hub/tool-repair.js'

/** Largest request body a fake reads; a malformed request is a 400, not a hang. */
const MAX_BODY_BYTES = 1_000_000

/**
 * Pause between writing the pre-cut frames and destroying the socket. A reset
 * that overtakes the frames would turn the intended mid-stream cut into a
 * failure before any output, and the report would depend on timing. The delay
 * lets the client drain what the case is about to cut.
 */
export const CUT_SETTLE_MS = 20

/**
 * Longest a gated cut waits for the client to pull the pre-cut frames; a client
 * that stops reading still gets its cut after this.
 */
export const CUT_GATE_MAX_MS = 5_000

/**
 * The highest loopback port `fetch` refuses before it opens a socket.
 *
 * The URL standard's bad-port list (…, 2049, 3659, 4045, 5060, 6000, 6665-6669,
 * 6679, 6697, 10080) ends at 10080, and the client rejects such a port itself:
 * the request never reaches the fake. Windows hands out dynamic ports from 1024
 * upward on this host, so `listen(0)` could give a fake one of them. The server
 * was healthy, every arm of its scenario failed by the port alone, and two runs
 * of the same seeds then produced different reports (measured: alpha on 2049,
 * beta on 3659 and 6679). A fake therefore binds above this ceiling.
 */
export const REFUSED_PORT_MAX = 10_080

/** First and last port the default walk hands out: above the refused list, below the usual services. */
export const FAKE_PORT_FIRST = 20_000
export const FAKE_PORT_LAST = 60_000

/**
 * The walk starts at a per-process offset, so parallel suites and a re-run after
 * a crash do not all ask for the same ports; a port still in TIME_WAIT or held
 * by another process is skipped by the walk itself.
 */
let nextFakePort = FAKE_PORT_FIRST + (process.pid % (FAKE_PORT_LAST - FAKE_PORT_FIRST))

/**
 * One port per call, until the range is used up.
 * @returns {Generator<number>}
 */
function* fakePorts() {
  for (let count = 0; count <= FAKE_PORT_LAST - FAKE_PORT_FIRST; count += 1) {
    const port = nextFakePort
    nextFakePort = nextFakePort >= FAKE_PORT_LAST ? FAKE_PORT_FIRST : nextFakePort + 1
    yield port
  }
}

/**
 * Split text into deterministic chunks of `size` characters.
 * @param {string} text
 * @param {number} size
 * @returns {string[]}
 */
export function chunkText(text, size) {
  const width = Number.isInteger(size) && size > 0 ? size : 1
  /** @type {string[]} */
  const chunks = []
  for (let at = 0; at < text.length; at += width) chunks.push(text.slice(at, at + width))
  return chunks
}

/**
 * @param {any} content
 * @returns {string}
 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * Whether an incoming request is a continuation and which text the harness has
 * shown. The pool appends the partial assistant answer and a user turn carrying
 * the continue note, so the last matching pair names the seam.
 *
 * @param {string} protocol
 * @param {any} body parsed request body
 * @returns {{ continuation: boolean, partial: string }}
 */
export function readContinuation(protocol, body) {
  const rows = Array.isArray(body?.messages) ? body.messages : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (!row || row.role !== 'user') continue
    const text = textOfContent(row.content)
    if (!text.includes(CONTINUE_NOTE)) continue
    const previous = rows[index - 1]
    const partial = previous && previous.role === 'assistant' ? textOfContent(previous.content) : ''
    return { continuation: true, partial }
  }
  return { continuation: false, partial: '' }
}

/**
 * The tool a regeneration request asks the arguments of, or undefined for any
 * other request.
 * @param {any} body parsed request body
 * @returns {string|undefined}
 */
export function readRegeneration(body) {
  const rows = Array.isArray(body?.messages) ? body.messages : []
  const last = [...rows].reverse().find(row => row && row.role === 'user')
  const text = last ? textOfContent(last.content) : ''
  if (!text.includes(REGENERATION_INSTRUCTION)) return undefined
  return /A call to the tool (\S+) was cut off/.exec(text)?.[1] ?? ''
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function commonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length)
  let index = 0
  while (index < max && a[index] === b[index]) index += 1
  return index
}

/**
 * The text and tool calls one member emits for one request.
 *
 * A continuation repeats at most `overlap` characters of the visible tail and
 * then emits everything after the visible prefix. If the visible text is not a
 * prefix of the reference (a bench invariant broken), the member restarts at the
 * longest common prefix instead of guessing past it.
 *
 * @param {import('./scenario.js').BenchMember} member
 * @param {{ continuation: boolean, partial: string }} request
 * @returns {{ thinking: string, text: string, lead: string, toolCalls: ReadonlyArray<{ name: string, arguments: any }> }}
 */
export function createScript(member, request) {
  const partial = request.continuation ? String(request.partial || '') : ''
  const startsAt = request.continuation
    ? (member.reference.text.startsWith(partial) ? partial.length : commonPrefixLength(partial, member.reference.text))
    : 0
  const overlap = request.continuation ? Math.min(Math.max(0, member.overlap), partial.length) : 0
  const lead = overlap > 0 ? partial.slice(-overlap) : ''
  return {
    thinking: member.thinking,
    text: lead + member.reference.text.slice(startsAt),
    lead,
    toolCalls: member.reference.toolCalls
  }
}

/**
 * @typedef {{ event?: string, data: any, meta: { kind: string, text?: string, toolIndex?: number } }} WireFrame
 */

/**
 * The Anthropic Messages SSE frames of one answer, in wire order.
 * @param {{ thinking: string, text: string, toolCalls: ReadonlyArray<{ name: string, arguments: any }> }} script
 * @param {{ model: string, tag: string, chunk: number, thinkingChunk: number, toolChunk: number }} options
 * @returns {WireFrame[]}
 */
export function anthropicFrames(script, options) {
  const { model, tag } = options
  /** @type {WireFrame[]} */
  const frames = []
  /** @param {string} event @param {any} data @param {{ kind: string, text?: string, toolIndex?: number }} meta */
  const push = (event, data, meta) => frames.push({ event, data, meta })
  push('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${tag}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 128, output_tokens: 0 }
    }
  }, { kind: 'message-start' })
  let index = 0
  if (script.thinking) {
    const block = index
    index += 1
    push('content_block_start', { type: 'content_block_start', index: block, content_block: { type: 'thinking', thinking: '' } }, { kind: 'thinking-start' })
    for (const piece of chunkText(script.thinking, options.thinkingChunk)) {
      push('content_block_delta', { type: 'content_block_delta', index: block, delta: { type: 'thinking_delta', thinking: piece } }, { kind: 'thinking-delta', text: piece })
    }
    push('content_block_delta', {
      type: 'content_block_delta',
      index: block,
      delta: { type: 'signature_delta', signature: `sig_${tag}_${script.thinking.length}` }
    }, { kind: 'thinking-signature' })
    push('content_block_stop', { type: 'content_block_stop', index: block }, { kind: 'thinking-stop' })
  }
  if (script.text) {
    const block = index
    index += 1
    push('content_block_start', { type: 'content_block_start', index: block, content_block: { type: 'text', text: '' } }, { kind: 'text-start' })
    for (const piece of chunkText(script.text, options.chunk)) {
      push('content_block_delta', { type: 'content_block_delta', index: block, delta: { type: 'text_delta', text: piece } }, { kind: 'text-delta', text: piece })
    }
    push('content_block_stop', { type: 'content_block_stop', index: block }, { kind: 'text-stop' })
  }
  script.toolCalls.forEach((call, number) => {
    const block = index
    index += 1
    const id = `toolu_${tag}_${number}`
    push('content_block_start', {
      type: 'content_block_start',
      index: block,
      content_block: { type: 'tool_use', id, name: call.name, input: {} }
    }, { kind: 'tool-start', toolIndex: number })
    for (const piece of chunkText(JSON.stringify(call.arguments), options.toolChunk)) {
      push('content_block_delta', {
        type: 'content_block_delta',
        index: block,
        delta: { type: 'input_json_delta', partial_json: piece }
      }, { kind: 'tool-json', toolIndex: number, text: piece })
    }
    push('content_block_stop', { type: 'content_block_stop', index: block }, { kind: 'tool-stop', toolIndex: number })
  })
  push('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: script.toolCalls.length ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: script.thinking.length + script.text.length }
  }, { kind: 'message-delta' })
  push('message_stop', { type: 'message_stop' }, { kind: 'message-stop' })
  return frames
}

/**
 * The OpenAI chat-completions SSE frames of one answer, in wire order.
 * @param {{ thinking: string, text: string, toolCalls: ReadonlyArray<{ name: string, arguments: any }> }} script
 * @param {{ model: string, tag: string, chunk: number, thinkingChunk: number, toolChunk: number }} options
 * @returns {WireFrame[]}
 */
export function chatFrames(script, options) {
  const { model, tag } = options
  const base = { id: `chatcmpl-${tag}`, object: 'chat.completion.chunk', created: 0, model }
  /** @type {WireFrame[]} */
  const frames = []
  /** @param {any} data @param {{ kind: string, text?: string, toolIndex?: number }} meta */
  const push = (data, meta) => frames.push({ data, meta })
  push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }, { kind: 'role' })
  for (const piece of chunkText(script.thinking, options.thinkingChunk)) {
    push({ ...base, choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }] }, { kind: 'thinking-delta', text: piece })
  }
  for (const piece of chunkText(script.text, options.chunk)) {
    push({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] }, { kind: 'text-delta', text: piece })
  }
  script.toolCalls.forEach((call, number) => {
    const id = `call_${tag}_${number}`
    chunkText(JSON.stringify(call.arguments), options.toolChunk).forEach((piece, part) => {
      push({
        ...base,
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: number,
              ...(part === 0 ? { id, type: 'function', function: { name: call.name, arguments: piece } } : { function: { arguments: piece } })
            }]
          },
          finish_reason: null
        }]
      }, { kind: 'tool-json', toolIndex: number, text: piece })
    })
  })
  push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: script.toolCalls.length ? 'tool_calls' : 'stop' }] }, { kind: 'finish' })
  push({
    ...base,
    choices: [],
    usage: { prompt_tokens: 128, completion_tokens: script.thinking.length + script.text.length, total_tokens: 128 + script.thinking.length + script.text.length }
  }, { kind: 'usage' })
  push('[DONE]', { kind: 'done' })
  return frames
}

/**
 * The wire frames of one member.
 * @param {import('./scenario.js').BenchMember} member
 * @param {{ thinking: string, text: string, lead: string, toolCalls: ReadonlyArray<{ name: string, arguments: any }> }} script
 * @param {string} model
 * @returns {WireFrame[]}
 */
export function buildFrames(member, script, model) {
  const options = {
    model,
    tag: member.id,
    chunk: member.chunk,
    thinkingChunk: member.thinkingChunk,
    toolChunk: member.toolChunk
  }
  return member.protocol === 'anthropic' ? anthropicFrames(script, options) : chatFrames(script, options)
}

/**
 * Serialize one frame as an SSE event.
 * @param {string} protocol
 * @param {WireFrame} frame
 * @returns {string}
 */
export function serializeFrame(protocol, frame) {
  if (frame.data === '[DONE]') return 'data: [DONE]\n\n'
  const payload = JSON.stringify(frame.data)
  return protocol === 'anthropic'
    ? `event: ${frame.event || frame.data?.type || 'message'}\ndata: ${payload}\n\n`
    : `data: ${payload}\n\n`
}

/**
 * How many frames to send before the socket is destroyed, and whether it is a
 * cut at all. A cut always lands on a frame boundary, so the parser has seen a
 * deterministic prefix and no half SSE frame.
 *
 * @param {WireFrame[]} frames
 * @param {{ point: string, chars?: number, toolIndex?: number, toolFrames?: number } | null} cut
 * @param {number} [lead] characters the continuation repeated at the start of its text
 * @returns {{ send: number, destroy: boolean }}
 */
export function planCut(frames, cut, lead = 0) {
  if (!cut) return { send: frames.length, destroy: false }
  if (cut.point === 'before-first-byte') return { send: 0, destroy: true }
  if (cut.point === 'after-tool-call') {
    const stops = frames.flatMap((frame, index) => frame.meta.kind === 'tool-stop' ? [index] : [])
    if (stops.length > 0) return { send: /** @type {number} */ (stops.at(-1)) + 1, destroy: true }
    const toolFrames = frames.flatMap((frame, index) => frame.meta.kind === 'tool-json' ? [{ index, toolIndex: frame.meta.toolIndex ?? 0 }] : [])
    if (toolFrames.length === 0) return { send: 0, destroy: true }
    const lastTool = Math.max(...toolFrames.map(frame => frame.toolIndex))
    const last = toolFrames.filter(frame => frame.toolIndex === lastTool).at(-1)
    return { send: /** @type {{ index: number }} */ (last).index + 1, destroy: true }
  }
  let thinking = 0
  let text = 0
  for (let index = 0; index < frames.length; index += 1) {
    const meta = frames[index].meta
    if (meta.kind === 'thinking-delta') {
      thinking += (meta.text || '').length
      if (cut.point === 'mid-thinking' && thinking >= (cut.chars ?? 0)) return { send: index + 1, destroy: true }
      continue
    }
    if (meta.kind === 'text-delta') {
      text += (meta.text || '').length
      if (cut.point === 'mid-text' && text - lead >= (cut.chars ?? 0)) return { send: index + 1, destroy: true }
      continue
    }
    if (meta.kind === 'tool-json' && cut.toolIndex !== undefined && meta.toolIndex === cut.toolIndex) {
      if (cut.toolFrames === undefined) return { send: index + 1, destroy: true }
      // After that many frames of this call's JSON, but never after the last,
      // so the JSON stays unfinished.
      const own = frames.flatMap((frame, at) => frame.meta.kind === 'tool-json' && frame.meta.toolIndex === cut.toolIndex ? [at] : [])
      const keep = Math.min(cut.toolFrames, Math.max(1, own.length - 1))
      return { send: own[keep - 1] + 1, destroy: true }
    }
  }
  return { send: frames.length, destroy: false }
}

/**
 * Read one request body, capped so a broken caller cannot grow the fake.
 * @param {http.IncomingMessage} request
 * @returns {Promise<string>}
 */
function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', chunk => {
      raw += chunk
      if (raw.length > MAX_BODY_BYTES) {
        request.destroy()
        reject(new Error('request body too large'))
      }
    })
    request.on('end', () => resolve(raw))
    request.on('error', reject)
  })
}

/**
 * @param {http.ServerResponse} response
 * @param {number} status
 * @param {any} body
 */
function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify(body))
}

/**
 * The path a member answers on.
 * @param {string} protocol
 * @returns {string}
 */
function pathOf(protocol) {
  return protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions'
}

/**
 * One fake pool member.
 *
 * @param {import('./scenario.js').BenchMember} member
 * @returns {{
 *   member: import('./scenario.js').BenchMember,
 *   origin: string,
 *   log: any[],
 *   listen: (options?: { ports?: Iterable<number> }) => Promise<string>,
 *   close: () => Promise<void>,
 *   resetLog: () => void,
 *   logSnapshot: () => any[],
 *   gateCuts: (maxMs?: number) => void,
 *   noteConsumed: (bytes: number) => void
 * }}
 */
export function createFakeProvider(member) {
  /** @type {any[]} */
  const log = []
  /** @type {http.Server|undefined} */
  let server = undefined
  /** Above 0, a cut waits for `noteConsumed` (at most this long) instead of the settle. */
  let gateMaxMs = 0
  /** @type {{ bytes: number, consumed: number, release: () => void } | undefined} */
  let pendingCut = undefined

  /**
   * Resolves once the client has pulled `bytes` body bytes or the gate expired.
   * @param {number} bytes
   * @returns {Promise<void>}
   */
  function consumed(bytes) {
    return new Promise(resolve => {
      const timer = setTimeout(release, gateMaxMs)
      timer.unref?.()
      const cut = { bytes, consumed: 0, release }
      function release() {
        clearTimeout(timer)
        if (pendingCut === cut) pendingCut = undefined
        resolve()
      }
      pendingCut = cut
    })
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  async function handle(request, response) {
    response.on('error', () => {})
    request.on('error', () => {})
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname.endsWith('/models')) {
      return json(response, 200, { object: 'list', data: [{ id: member.model, object: 'model' }] })
    }
    if (request.method !== 'POST' || url.pathname !== pathOf(member.protocol)) {
      return json(response, 404, { error: { message: 'not found' } })
    }
    let body
    try {
      body = JSON.parse((await readBody(request)) || '{}')
    } catch {
      return json(response, 400, { error: { message: 'bad json' } })
    }
    const incoming = readContinuation(member.protocol, body)
    // A regeneration request is answered the way a model would: the reference
    // arguments of the named tool as plain JSON text.
    const regeneration = readRegeneration(body)
    const script = regeneration === undefined
      ? createScript(member, incoming)
      : { thinking: '', lead: '', toolCalls: [], text: JSON.stringify(member.reference.toolCalls.find(call => call.name === regeneration)?.arguments ?? {}) }
    const frames = buildFrames(member, script, typeof body.model === 'string' ? body.model : member.model)
    const plan = planCut(frames, member.cut, script.lead.length)
    const sent = frames.slice(0, plan.send)
    const textOf = (/** @type {string} */ kind) => sent.filter(frame => frame.meta.kind === kind).map(frame => frame.meta.text || '').join('')
    const lastFrameByTool = new Map()
    for (let index = 0; index < frames.length; index += 1) {
      const frame = frames[index]
      if (frame.meta.kind === 'tool-stop' || frame.meta.kind === 'tool-json') lastFrameByTool.set(frame.meta.toolIndex ?? 0, index)
    }
    log.push({
      protocol: member.protocol,
      model: body.model || member.model,
      continuation: incoming.continuation,
      ...(regeneration !== undefined ? { regeneration: true } : {}),
      partial: incoming.partial,
      overlap: script.lead.length,
      thinking: script.thinking,
      text: script.text,
      system: Array.isArray(body.system)
        ? body.system.map((/** @type {any} */ block) => typeof block?.text === 'string' ? block.text : '')
        : typeof body.system === 'string' ? [body.system] : [],
      requestHeaders: {
        'anthropic-version': typeof request.headers['anthropic-version'] === 'string' ? request.headers['anthropic-version'] : undefined,
        'anthropic-beta': typeof request.headers['anthropic-beta'] === 'string' ? request.headers['anthropic-beta'] : undefined,
        'content-type': typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined
      },
      sentThinking: textOf('thinking-delta'),
      sentText: textOf('text-delta'),
      toolCalls: script.toolCalls.map(call => call.name),
      sentToolCalls: [...lastFrameByTool].filter(([, index]) => index < plan.send).length,
      // What the member reported as usage before the cut: the bench prompt and
      // the characters it actually sent, so a salvaged turn can be compared.
      usage: { inputTokens: BENCH_PROMPT_TOKENS, outputTokens: textOf('thinking-delta').length + textOf('text-delta').length },
      cut: member.cut,
      status: plan.destroy ? 'cut' : 'finished'
    })
    if (plan.destroy) {
      if (plan.send === 0) {
        response.destroy()
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' })
      const payload = sent.map(frame => serializeFrame(member.protocol, frame)).join('')
      // Armed before the write: the client may pull the bytes before the write callback runs.
      const drained = gateMaxMs > 0 ? consumed(Buffer.byteLength(payload)) : undefined
      response.write(payload, () => {
        if (drained) void drained.then(() => response.destroy())
        else setTimeout(() => response.destroy(), CUT_SETTLE_MS)
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' })
    for (const frame of frames) response.write(serializeFrame(member.protocol, frame))
    response.end()
  }

  server = http.createServer((request, response) => {
    handle(request, response).catch(() => {
      try {
        response.destroy()
      } catch {
        // The socket may already be gone.
      }
    })
  })
  server.on('clientError', (_error, socket) => socket.destroy())

  return {
    member,
    log,
    get origin() {
      const address = server?.address()
      return typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : ''
    },
    /**
     * Bind on a loopback port the client can reach.
     * @param {{ ports?: Iterable<number> }} [options] `ports` tries exactly these instead of the walk
     * @returns {Promise<string>} the origin
     */
    async listen(options = {}) {
      /** @type {any} */
      let lastError
      for (const port of options.ports ?? fakePorts()) {
        if (!Number.isInteger(port) || port <= REFUSED_PORT_MAX) continue
        try {
          await new Promise((resolve, reject) => {
            /** @param {any} error */
            const failed = error => {
              server?.off('listening', listening)
              reject(error)
            }
            const listening = () => {
              server?.off('error', failed)
              resolve(undefined)
            }
            server?.once('error', failed)
            server?.once('listening', listening)
            server?.listen(port, '127.0.0.1')
          })
          return `http://127.0.0.1:${port}`
        } catch (error) {
          // A port another process holds, one still in TIME_WAIT, or one this
          // host reserves (Hyper-V excludes ranges) is not this fake's: the walk
          // moves on instead of failing the scenario.
          const code = /** @type {any} */ (error)?.code
          if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
          lastError = error
        }
      }
      throw new Error(`${member.id}: no loopback port the client accepts${lastError ? ` (${lastError.code})` : ''}`)
    },
    async close() {
      const done = new Promise(resolve => {
        if (!server) return resolve(undefined)
        server.close(() => resolve(undefined))
      })
      server?.closeAllConnections?.()
      await done
    },
    resetLog() {
      log.length = 0
    },
    logSnapshot() {
      return log.map(entry => ({ ...entry }))
    },
    gateCuts(maxMs = CUT_GATE_MAX_MS) {
      gateMaxMs = maxMs
    },
    noteConsumed(bytes) {
      const cut = pendingCut
      if (!cut) return
      cut.consumed += bytes
      if (cut.consumed >= cut.bytes) cut.release()
    }
  }
}
