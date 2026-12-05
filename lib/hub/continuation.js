/**
 * Mid-stream continuation for the failover pool.
 *
 * Before its first output chunk a failed member simply hands the request to
 * the next one. After output has started the harness has already shown part
 * of an answer, and a plain retry would answer twice. This module lets the
 * pool keep that answer instead:
 *
 * - Tool calls are released as a whole. Their chunks are held until the
 *   block ends, so the harness never sees half a tool call with truncated
 *   JSON arguments; a call cut in the middle is dropped as if it never began.
 * - When the cut leaves complete tool calls visible, the call ends right there
 *   with `tool-calls`: the harness runs them and the next step goes on. No
 *   further model call is needed ("salvage").
 * - Otherwise the next member continues the text. It receives the same
 *   messages plus the visible partial answer as an assistant message and a
 *   short reminder to go on from its last character (never an assistant
 *   prefill, which Claude 4.6 and later reject). Its text is merged into the
 *   open text block. A repeated tail at the seam is trimmed, also when the
 *   member restarts further back and repeats more than one window: the text is
 *   held while it matches the visible tail and only what follows is shown.
 * - A continuation that adds nothing (only reasoning, or only a repeat) counts
 *   as a failed attempt, so the next member tries or the cut reaches the
 *   harness; a truncated answer never ends as a successful stop.
 * - Reasoning of a continuing member is dropped (it belongs to a different
 *   model and cannot be replayed), and so is its `replayState`, whose blocks
 *   would no longer line up with the merged message.
 * - Usage chunks wait for the finish: a cut member's usage is discarded and the
 *   continuing member's usage, which covers the whole context, is the one the
 *   harness sees. A salvaged call keeps the cut member's usage.
 *
 * Chunks of the first member keep their indices, so a call without a cut is
 * unchanged apart from tool calls arriving in one piece and usage arriving
 * right before the finish.
 */

import { randomBytes } from 'node:crypto'

import { systemReminder } from '../system-reminder.js'

/** Cuts one pool call may continue from before the failure goes to the harness. */
export const MAX_CONTINUATIONS = 2

/** Characters of continued text held back to find a repeated tail at the seam. */
export const SEAM_WINDOW = 160

/** Shortest repeated tail that is trimmed; shorter matches are likely chance. */
export const MIN_OVERLAP = 12

export const CONTINUE_NOTE = 'Your previous answer was cut off by a connection failure right after the text above. ' +
  'Continue it exactly where it stopped: begin with the next characters, do not repeat anything already written, ' +
  'and do not mention the interruption.'

/** The block key of chunks that carry no index. */
const UNINDEXED = 'default'

/**
 * Length of the longest tail of `before` that `head` starts with, when it is at
 * least `min` characters long; otherwise 0.
 *
 * @param {string} before
 * @param {string} head
 * @param {number} [min]
 */
export function seamOverlap(before, head, min = MIN_OVERLAP) {
  const max = Math.min(before.length, head.length)
  for (let length = max; length >= min; length -= 1) {
    if (before.endsWith(head.slice(0, length))) return length
  }
  return 0
}

/**
 * The messages a continuing member receives: the original request, the partial
 * answer the harness has shown and the reminder to go on. Without visible text
 * the request is the original one.
 *
 * @param {readonly any[]} messages
 * @param {string} partial
 */
export function continuationMessages(messages, partial) {
  if (!partial) return [...messages]
  return [
    ...messages,
    { role: 'assistant', content: [{ type: 'text', text: partial }] },
    { role: 'user', content: [{ type: 'text', text: systemReminder(CONTINUE_NOTE) }] }
  ]
}

/** @param {any} chunk @returns {number|string} */
function keyOf(chunk) {
  return Number.isInteger(chunk?.index) ? chunk.index : UNINDEXED
}

/**
 * A chunk placed at a visible block key; the unindexed key keeps the chunk
 * without an index, as the first member sent it.
 * @param {any} chunk
 * @param {number|string} key
 */
function placed(chunk, key) {
  if (key !== UNINDEXED) return { ...chunk, index: key }
  const { index: _index, ...rest } = chunk
  return rest
}

/**
 * Follows what the harness has been shown during one pool call and rewrites
 * the chunks of a continuing member so the call reads as one answer.
 */
export class OutputTracker {
  constructor() {
    /** @type {Map<number|string, { type: string, text: string, open: boolean }>} visible blocks by visible key */
    this.blocks = new Map()
    /** @type {Array<number|string>} visible block keys in the order they opened */
    this.order = []
    /** Complete tool calls the harness has seen. */
    this.toolCalls = 0
    /** First free visible index for blocks of a continuing member. */
    this.nextIndex = 0
    /** Continuations started in this call. */
    this.continuations = 0
    /** @type {Map<number|string, any[]>} tool-call chunks held until their block ends, by visible key */
    this.pending = new Map()
    /** @type {any[]} usage chunks held until the finish */
    this.usage = []
    /** @type {any} the current attempt: identity for the first member, a remap for a continuation */
    this.segment = { continuing: false }
    /** @type {any} state saved when the current attempt began */
    this.saved = undefined
  }

  /**
   * Start one member attempt. `merge` is the open text block a continuation
   * writes into, when the cut happened inside text. When the cut closed its
   * text block (a tool call was in flight), `merge` is undefined but the
   * continued text still has to be trimmed against the text already shown:
   * `target` becomes the continuation's first text block and `before` is the
   * shown text.
   * @param {{ continuing: boolean, merge?: number|string }} [options]
   */
  beginAttempt(options = { continuing: false }) {
    this.saved = this.snapshot()
    this.segment = options.continuing
      ? {
          continuing: true,
          merge: options.merge,
          target: options.merge,
          before: options.merge !== undefined ? (this.blocks.get(options.merge)?.text || '') : this.partialText(),
          merged: false,
          map: new Map(),
          seam: undefined,
          match: undefined,
          produced: false,
          empty: false
        }
      : { continuing: false }
  }

  /** Undo everything the failed attempt recorded; none of it reached the harness. */
  rollback() {
    if (this.saved) this.restore(this.saved)
    this.pending.clear()
    this.usage = []
  }

  /** Whether the cut fell inside a tool call whose JSON had not ended. */
  get inToolCall() {
    return this.pending.size > 0
  }

  /**
   * The tool calls the cut left open, each with its joined JSON text and the
   * name and id its deltas carried.
   * @returns {Array<{ index: number|string, blockType: 'tool-call', name?: string, id?: string, json: string }>}
   */
  pendingToolCalls() {
    return [...this.pending].map(([key, chunks]) => {
      /** @type {string|undefined} */
      let name
      /** @type {string|undefined} */
      let id
      let json = ''
      for (const chunk of chunks) {
        if (typeof chunk?.name === 'string' && chunk.name) name = chunk.name
        if (typeof chunk?.id === 'string' && chunk.id) id = chunk.id
        if (chunk?.type === 'tool-call-delta') json += String(chunk.argumentsDelta ?? '')
      }
      return { index: key, blockType: /** @type {'tool-call'} */ ('tool-call'), ...(name ? { name } : {}), ...(id ? { id } : {}), json }
    })
  }

  /**
   * End the call with a repaired tool call in place of the cut one: open blocks
   * close, the call goes out whole on a fresh visible index (the cut deltas
   * never reach the harness), and the call finishes as a tool-calls step with
   * the cut member's usage.
   * @param {{ call: { name: string, id?: string }, argsJson: string }} repaired
   * @returns {any[]}
   */
  repaired({ call, argsJson }) {
    this.pending.clear()
    const usage = this.usage.at(-1)
    this.usage = []
    /** @type {any[]} */
    const chunks = []
    if (this.segment.continuing) chunks.push(...this.flushSeam())
    for (const key of [...this.order]) {
      const block = this.blocks.get(key)
      if (!block?.open) continue
      block.open = false
      chunks.push(placed({ type: 'block-end', block: { type: block.type, text: block.text } }, key))
    }
    const index = this.nextIndex
    this.reserve(index)
    const id = call.id || `call_${randomBytes(12).toString('hex')}`
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: argsJson })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: argsJson } })
    this.toolCalls += 1
    if (usage) chunks.push(usage)
    chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
    return chunks
  }

  /** Whether the current continuation ended without adding text or a tool call. */
  get emptyContinuation() {
    return this.segment.continuing === true && this.segment.empty === true
  }

  /** @private */
  snapshot() {
    return {
      blocks: new Map([...this.blocks].map(([key, block]) => [key, { ...block }])),
      order: [...this.order],
      toolCalls: this.toolCalls,
      nextIndex: this.nextIndex
    }
  }

  /** @private @param {any} state */
  restore(state) {
    this.blocks = state.blocks
    this.order = state.order
    this.toolCalls = state.toolCalls
    this.nextIndex = state.nextIndex
  }

  /**
   * Keep a visible key from being reused for a continuing member's blocks; an
   * unindexed block holds index 0, which is where a harness would put it.
   * @private @param {number|string} key
   */
  reserve(key) {
    const index = key === UNINDEXED ? 0 : key
    if (typeof index === 'number' && index >= this.nextIndex) this.nextIndex = index + 1
  }

  /** @private @param {number|string} key @param {string} type */
  open(key, type) {
    if (!this.blocks.has(key)) this.order.push(key)
    this.blocks.set(key, { type, text: '', open: true })
    this.reserve(key)
  }

  /**
   * The chunks to forward now for one chunk of the current member.
   * @param {any} chunk
   * @returns {any[]}
   */
  admit(chunk) {
    if (!chunk || typeof chunk !== 'object') return [chunk]
    return this.segment.continuing ? this.admitContinued(chunk) : this.admitFirst(chunk)
  }

  /** @private @param {any} chunk */
  admitFirst(chunk) {
    const key = keyOf(chunk)
    switch (chunk.type) {
      case 'block-start':
        if (chunk.blockType === 'tool-call') {
          this.pending.set(key, [chunk])
          this.reserve(key)
          return []
        }
        this.open(key, chunk.blockType === 'reasoning' ? 'reasoning' : 'text')
        return [chunk]
      case 'text-delta':
      case 'reasoning-delta': {
        if (!this.blocks.has(key)) this.open(key, chunk.type === 'text-delta' ? 'text' : 'reasoning')
        const block = this.blocks.get(key)
        if (block) block.text += String(chunk.text ?? chunk.delta ?? '')
        return [chunk]
      }
      case 'tool-call-delta': {
        const held = this.pending.get(key)
        if (held) held.push(chunk)
        else this.pending.set(key, [chunk])
        this.reserve(key)
        return []
      }
      case 'block-end': {
        const held = this.pending.get(key)
        if (held) {
          this.pending.delete(key)
          this.toolCalls += 1
          return [...held, chunk]
        }
        const block = this.blocks.get(key)
        if (block) {
          block.open = false
          if (typeof chunk.block?.text === 'string') block.text = chunk.block.text
        }
        return [chunk]
      }
      case 'usage':
        this.usage.push(chunk)
        return []
      case 'finish':
        return this.finishing(chunk, false)
      default:
        return [chunk]
    }
  }

  /** @private @param {any} chunk */
  admitContinued(chunk) {
    const segment = this.segment
    const key = keyOf(chunk)
    switch (chunk.type) {
      case 'block-start': {
        if (chunk.blockType === 'reasoning') {
          segment.map.set(key, null)
          return []
        }
        if (chunk.blockType !== 'tool-call' && segment.merge !== undefined && !segment.merged) {
          // The continued text goes on in the block the cut left open.
          segment.merged = true
          segment.map.set(key, segment.merge)
          segment.seam = ''
          return []
        }
        const out = this.closeMerge()
        const visible = this.nextIndex
        segment.map.set(key, visible)
        if (chunk.blockType === 'tool-call') {
          this.reserve(visible)
          this.pending.set(visible, [placed(chunk, visible)])
          return out
        }
        this.open(visible, 'text')
        out.push(placed(chunk, visible))
        // The first text block of a continuation whose text block was already
        // closed still starts at the seam: hold it while it matches the shown
        // tail (or the whole shown text) instead of showing a second copy.
        if (segment.target === undefined && segment.before) {
          segment.target = visible
          segment.seam = ''
        }
        return out
      }
      case 'reasoning-delta':
        if (!segment.map.has(key)) segment.map.set(key, null)
        return []
      case 'text-delta': {
        if (!segment.map.has(key)) {
          return this.admitContinued({ type: 'block-start', ...(chunk.index !== undefined ? { index: chunk.index } : {}), blockType: 'text' })
            .concat(this.admitContinued(chunk))
        }
        const visible = segment.map.get(key)
        if (visible === null || visible === undefined) return []
        const text = String(chunk.text ?? chunk.delta ?? '')
        if (visible === segment.target) {
          if (segment.match) return this.feedMatch(text, chunk)
          if (segment.seam !== undefined) {
            segment.seam += text
            if (segment.seam.length < SEAM_WINDOW) return []
            return this.releaseSeam(chunk, false)
          }
          return this.emitMerged(text, chunk)
        }
        const block = this.blocks.get(visible)
        if (block) block.text += text
        if (text) segment.produced = true
        return [placed(chunk, visible)]
      }
      case 'tool-call-delta': {
        /** @type {any[]} */
        let out = []
        if (!segment.map.has(key)) {
          out = this.closeMerge()
          const visible = this.nextIndex
          segment.map.set(key, visible)
          this.reserve(visible)
          this.pending.set(visible, [])
        }
        const visible = segment.map.get(key)
        if (visible === null || visible === undefined) return out
        const held = this.pending.get(visible)
        if (held) held.push(placed(chunk, visible))
        return out
      }
      case 'block-end': {
        if (!segment.map.has(key)) return []
        const visible = segment.map.get(key)
        if (visible === null || visible === undefined) return []
        const held = this.pending.get(visible)
        if (held) {
          this.pending.delete(visible)
          this.toolCalls += 1
          segment.produced = true
          return [...held, placed(chunk, visible)]
        }
        if (visible === segment.merge) return this.closeMerge()
        const block = this.blocks.get(visible)
        if (!block) return []
        if (visible === segment.target) {
          // The first text block of the continuation was trimmed at the seam,
          // so the provider's own block text cannot replace the kept text.
          const out = this.flushSeam()
          block.open = false
          segment.target = undefined
          return [...out, placed({ ...chunk, block: { ...(chunk.block || {}), type: 'text', text: block.text } }, visible)]
        }
        if (typeof chunk.block?.text === 'string') block.text = chunk.block.text
        block.open = false
        return [placed({ ...chunk, block: { ...(chunk.block || {}), type: 'text', text: block.text } }, visible)]
      }
      case 'usage':
        this.usage.push(chunk)
        return []
      case 'finish':
        return this.finishing(chunk, true)
      default:
        return [chunk]
    }
  }

  /**
   * Show continued text in the merged block.
   * @private
   * @param {string} text
   * @param {any} [template] the delta the text came with
   */
  emitMerged(text, template) {
    const segment = this.segment
    const target = segment.target
    const block = target === undefined ? undefined : this.blocks.get(target)
    if (!block || !text) return []
    block.text += text
    segment.produced = true
    return [placed({ ...(template || {}), type: 'text-delta', text }, target)]
  }

  /**
   * Release the held start of continued text, minus a tail it repeated. A
   * head that restarts inside the visible tail without reaching its end may be
   * a longer repeat: it stays held and `feedMatch` follows it.
   * @private
   * @param {any} template the delta that filled the window
   * @param {boolean} final no more text follows
   */
  releaseSeam(template, final) {
    const segment = this.segment
    if (segment.seam === undefined) return []
    const head = segment.seam
    segment.seam = undefined
    const block = segment.target === undefined ? undefined : this.blocks.get(segment.target)
    if (!block) return []
    // Compare with the text the harness has already seen, not with the block
    // that receives the kept text: a closed text block starts empty while the
    // shown answer is in an earlier block.
    const before = segment.before !== undefined ? segment.before : block.text
    const overlap = seamOverlap(before, head)
    if (overlap > 0) return this.emitMerged(head.slice(overlap), template)
    if (!final && head.length >= MIN_OVERLAP) {
      const start = before.lastIndexOf(head)
      if (start >= 0 && start + head.length < before.length) {
        segment.match = { pos: start + head.length, held: head }
        return []
      }
    }
    return this.emitMerged(head, template)
  }

  /**
   * Follow a long repeat: drop text while it matches the visible tail, show
   * what follows its end. A repeat that turns into other words before the end
   * was no repeat; then everything held is shown.
   * @private
   * @param {string} text
   * @param {any} template
   */
  feedMatch(text, template) {
    const segment = this.segment
    const match = segment.match
    // The repeat is followed against the shown text, which may live in a block
    // that was closed before the cut.
    const visible = segment.before !== undefined ? segment.before : (this.blocks.get(segment.target)?.text || '')
    let index = 0
    while (index < text.length && match.pos < visible.length && text[index] === visible[match.pos]) {
      index += 1
      match.pos += 1
    }
    if (match.pos >= visible.length) {
      segment.match = undefined
      return this.emitMerged(text.slice(index), template)
    }
    if (index < text.length) {
      segment.match = undefined
      return this.emitMerged(match.held + text, template)
    }
    match.held += text
    return []
  }

  /**
   * End the seam: a still-matching repeat is dropped, a short held head is
   * released with its overlap trimmed.
   * @private
   */
  flushSeam() {
    const segment = this.segment
    if (segment.match) {
      segment.match = undefined
      return []
    }
    return segment.seam !== undefined ? this.releaseSeam(undefined, true) : []
  }

  /**
   * Close the text block the cut left open, with the whole text it holds now.
   * @private
   */
  closeMerge() {
    const segment = this.segment
    if (!segment.continuing || segment.merge === undefined) return []
    const out = this.flushSeam()
    const block = this.blocks.get(segment.merge)
    if (block?.open) {
      block.open = false
      out.push(placed({ type: 'block-end', block: { type: 'text', text: block.text } }, segment.merge))
    }
    segment.merge = undefined
    segment.target = undefined
    return out
  }

  /**
   * Flush what waits for the end of the call: held tool calls of an ended
   * stream, the seam, the open merged block and the last usage. A continuation
   * that added nothing emits nothing and is marked empty instead.
   * @private
   * @param {any} chunk
   * @param {boolean} continued
   */
  finishing(chunk, continued) {
    /** @type {any[]} */
    const out = []
    if (continued) {
      const seam = this.flushSeam()
      if (!this.segment.produced) {
        this.segment.empty = true
        return []
      }
      out.push(...seam, ...this.closeMerge())
    }
    for (const held of this.pending.values()) out.push(...held)
    this.pending.clear()
    const usage = this.usage.at(-1)
    this.usage = []
    if (usage) out.push(usage)
    if (continued && chunk.replayState !== undefined) {
      const { replayState: _dropped, ...rest } = chunk
      out.push(rest)
    } else {
      out.push(chunk)
    }
    return out
  }

  /**
   * The end of a call that no member could continue: the held start of
   * continued text, the last usage and the failure. A tool call that never
   * completed stays unseen.
   * @param {any} finish
   */
  *release(finish) {
    this.pending.clear()
    if (this.segment.continuing) yield* this.flushSeam()
    const usage = this.usage.at(-1)
    this.usage = []
    if (usage) yield usage
    if (finish) yield finish
  }

  /** Visible text of the call so far, in block order. */
  partialText() {
    return this.order
      .map(key => this.blocks.get(key))
      .filter(block => block && block.type === 'text')
      .map(block => block?.text || '')
      .join('')
  }

  /**
   * React to a failure after output started. Held tool calls are dropped and
   * open reasoning closes with what arrived.
   *
   * With complete tool calls already visible the call ends here (`salvaged`),
   * with the cut member's usage; otherwise that usage is dropped and the
   * result names the messages for the next member and the open text block it
   * continues.
   *
   * @param {readonly any[]} messages the original request messages
   * @returns {{ salvaged: true, chunks: any[] } | { salvaged: false, chunks: any[], messages: any[], merge: number|string|undefined }}
   */
  cut(messages) {
    this.pending.clear()
    const usage = this.usage.at(-1)
    this.usage = []
    /** @type {any[]} */
    const chunks = []
    // A continuation cut before its seam was shown: what it held is shown now.
    if (this.segment.continuing) chunks.push(...this.flushSeam())
    const keys = [...this.order]
    if (this.toolCalls > 0) {
      for (const key of keys) {
        const block = this.blocks.get(key)
        if (!block?.open) continue
        block.open = false
        chunks.push(placed({ type: 'block-end', block: { type: block.type, text: block.text } }, key))
      }
      if (usage) chunks.push(usage)
      chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
      return { salvaged: true, chunks }
    }
    /** @type {number|string|undefined} */
    let merge
    for (const key of keys) {
      const block = this.blocks.get(key)
      if (!block?.open) continue
      if (block.type === 'text') {
        merge = key
        continue
      }
      block.open = false
      chunks.push(placed({ type: 'block-end', block: { type: block.type, text: block.text } }, key))
    }
    // Only the last open text block can go on; an earlier one is closed.
    for (const key of keys) {
      const block = this.blocks.get(key)
      if (key === merge || !block?.open) continue
      block.open = false
      chunks.push(placed({ type: 'block-end', block: { type: 'text', text: block.text } }, key))
    }
    this.continuations += 1
    return { salvaged: false, chunks, messages: continuationMessages(messages, this.partialText()), merge }
  }
}
