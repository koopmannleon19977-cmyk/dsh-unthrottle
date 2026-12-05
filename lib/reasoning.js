/**
 * Which pool member can read the thinking a conversation carries. A signed
 * thinking block travels in an assistant message's `replayState` envelope,
 * which names the provider that signed it. The provider modules replay only
 * their own envelopes (anthropicReplayFor ignores every other provider), and
 * Anthropic binds a block to the account that generated it, so a block replayed
 * under another account is dropped without an error. Nothing here moves
 * thinking between models; it only decides who goes first and records a drop.
 */

/** @param {any} message */
function envelopeOf(message) {
  const envelope = message?.source?.replayState ?? message?.replayState
  if (!envelope || typeof envelope !== 'object') return undefined
  const provider = envelope.response?.provider
  if (typeof provider !== 'string' || !provider) return undefined
  if (!Array.isArray(envelope.blocks) || envelope.blocks.length === 0) return undefined
  const model = envelope.response.model
  const slot = envelope.response.slot
  return { provider, ...(typeof model === 'string' && model ? { model } : {}), ...(typeof slot === 'string' ? { slot } : {}) }
}

/**
 * The provider (and model) of the latest signed thinking in the messages.
 * @param {ReadonlyArray<any>|undefined} messages
 * @returns {{ provider: string, model?: string, slot?: string }|undefined}
 */
export function thinkingSource(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const source = envelopeOf(message)
    if (source) return source
  }
  return undefined
}

const THINKING_PARTS = new Set(['thinking', 'redacted_thinking', 'reasoning'])

/**
 * Providers that bind signed thinking to the account that generated it
 * (providers/anthropic.js hashes the account into the prefix digest). For the
 * others only the provider is checked, as their replay readers do.
 */
export const ACCOUNT_BOUND = Object.freeze(new Set(['anthropic']))

/**
 * Whether the messages carry any thinking: a signed envelope or a thinking or
 * reasoning content part.
 * @param {ReadonlyArray<any>|undefined} messages
 */
export function hasThinking(messages) {
  if (thinkingSource(messages)) return true
  if (!Array.isArray(messages)) return false
  return messages.some(message => message?.role === 'assistant' && Array.isArray(message.content) &&
    message.content.some((/** @type {any} */ part) => THINKING_PARTS.has(part?.type)))
}

/**
 * Whether a member replays the thinking: the provider that signed it and the
 * same account slot, when the envelope was stamped with one (or the member
 * that wrote it is known). An unstamped envelope from before 1.12 compares the
 * provider only. No thinking: every member can serve.
 * @param {{ provider: string, model?: string, slot?: string }|undefined} source
 * @param {{ provider: string, model?: string, slot?: string }} to
 * @param {{ provider: string, model?: string, slot?: string }} [from] the member that wrote it, when known
 */
export function canReadThinking(source, to, from) {
  if (!source) return true
  if (!to || to.provider !== source.provider) return false
  if (!ACCOUNT_BOUND.has(source.provider)) return true
  if (typeof source.slot === 'string') return (to.slot ?? '') === source.slot
  if (from && (from.slot || to.slot) && from.slot !== to.slot) return false
  return true
}

/**
 * Mark a finish chunk's replay envelope with the account slot of the member
 * that wrote it: a pinned member's slot, or for an unpinned one the account
 * that was active when it served ('' when none is named). Anthropic binds signed
 * thinking to the account, so only a member of the same slot can replay it;
 * the slot is a configured name, never an account id. Other chunks pass as
 * they are; the original chunk is not changed.
 * @param {any} chunk
 * @param {{ provider: string, slot?: string }} member
 */
export function stampThinking(chunk, member) {
  const response = chunk?.type === 'finish' ? chunk.replayState?.response : undefined
  if (!response || typeof response !== 'object') return chunk
  return { ...chunk, replayState: { ...chunk.replayState, response: { ...response, slot: typeof member?.slot === 'string' ? member.slot : '' } } }
}
