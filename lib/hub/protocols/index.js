/**
 * Protocol family registry.
 *
 * A protocol module turns a validated descriptor into wire calls. The contract
 * is intentionally small so the four families stay interchangeable:
 *
 *   id: string
 *   displayName: string
 *   listModels({ descriptor, apiKey, fetchImpl?, signal?, timeoutMs? })
 *     -> Promise<{ source: 'live'|'static', models: Array<{ id, name?, contextWindow? }> }>
 *   stream(request) -> AsyncIterable<StreamChunk>
 *     request: { descriptor, apiKey, model, system?, messages, tools?, maxTokens?,
 *                temperature?, stop?, reasoningEffort?, signal?, fetchImpl?,
 *                timeoutMs?, idleTimeoutMs? }
 *
 * `gemini` completes the four families.
 */

import * as anthropicMessages from './anthropic-messages.js'
import * as gemini from './gemini.js'
import * as openaiChat from './openai-chat.js'
import * as openaiResponses from './openai-responses.js'

/** @type {Record<string, any>} */
export const protocols = Object.freeze({
  'openai-chat': openaiChat,
  'openai-responses': openaiResponses,
  'anthropic-messages': anthropicMessages,
  gemini
})

/**
 * @param {string} protocol
 */
export function protocolFor(protocol) {
  return protocols[protocol]
}

export function implementedProtocols() {
  return Object.keys(protocols)
}
