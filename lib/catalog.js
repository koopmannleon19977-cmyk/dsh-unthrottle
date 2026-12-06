/**
 * Model metadata. Provider list endpoints rarely report full limits across all
 * routes, so rules here supply accurate 2026-11-27 windows, ceilings, and
 * reasoning effort surfaces (while letting live metadata enrich them when
 * available) and fall back conservatively on unknown ids.
 */

import { defaultEffortFor, effortsFor, isAdaptiveModel, modelFamily, supportsMidConversationSystem } from './providers/anthropic.js'
import { effortsFor as openaiEfforts } from './providers/openai.js'

/** @typedef {{ contextWindow: number, maxOutputTokens: number, input: ('text'|'image')[], reasoning?: string[], defaultEffort?: string }} ModelShape */

// Claude 5.x: 1M context and 128K output (models overview, checked 2026-11-28).
/** @type {ModelShape} */
const CLAUDE_5 = { contextWindow: 1_000_000, maxOutputTokens: 128_000, input: ['text', 'image'] }
/** @type {ModelShape} */
const CLAUDE_1M = { contextWindow: 1_000_000, maxOutputTokens: 64_000, input: ['text', 'image'] }
/** @type {ModelShape} */
const CLAUDE_200K = { contextWindow: 200_000, maxOutputTokens: 64_000, input: ['text', 'image'] }

/** @type {ModelShape} */
const GROK_FRONTIER = {
  contextWindow: 500_000,
  maxOutputTokens: 64_000,
  input: ['text', 'image'],
  reasoning: ['low', 'medium', 'high', 'xhigh'],
  defaultEffort: 'high'
}
// docs.x.ai models/reasoning (checked 2026-11-28): 4.5 has no xhigh; 4.3 has a
// 1M window and none/low/medium with low as default; 4.20 has a 1M window.
/** @type {ModelShape} */
const GROK_45 = { ...GROK_FRONTIER, reasoning: ['low', 'medium', 'high'] }
/** @type {ModelShape} */
const GROK_43 = {
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  input: ['text', 'image'],
  reasoning: ['none', 'low', 'medium'],
  defaultEffort: 'low'
}
/** @type {ModelShape} */
const GROK_420_REASONING = {
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  input: ['text', 'image'],
  reasoning: ['low', 'medium', 'high'],
  defaultEffort: 'medium'
}
/** @type {ModelShape} */
const GROK_420_PLAIN = {
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  input: ['text', 'image']
}
/** @type {ModelShape} */
const GROK_FAST_REASONING = {
  contextWindow: 2_000_000,
  maxOutputTokens: 32_000,
  input: ['text', 'image'],
  reasoning: ['low', 'medium', 'high'],
  defaultEffort: 'medium'
}
/** @type {ModelShape} */
const GROK_FAST_PLAIN = {
  contextWindow: 2_000_000,
  maxOutputTokens: 32_000,
  input: ['text', 'image']
}
/** @type {ModelShape} */
const GROK_CODE_FAST = {
  contextWindow: 2_000_000,
  maxOutputTokens: 32_000,
  input: ['text'],
  reasoning: ['low', 'medium', 'high'],
  defaultEffort: 'medium'
}
/** @type {ModelShape} */
const GROK_LEGACY = { contextWindow: 128_000, maxOutputTokens: 16_384, input: ['text'] }

/** @type {ModelShape} */
const GEMINI_LARGE = {
  contextWindow: 1_048_576,
  maxOutputTokens: 65_536,
  input: ['text', 'image'],
  reasoning: ['low', 'medium', 'high'],
  defaultEffort: 'medium'
}
/** @type {ModelShape} */
const GEMINI_PRO = {
  contextWindow: 2_097_152,
  maxOutputTokens: 65_536,
  input: ['text', 'image'],
  reasoning: ['low', 'high'],
  defaultEffort: 'high'
}

/**
 * @param {string} provider
 * @param {string} model
 * @returns {ModelShape}
 */
export function describe(provider, model) {
  const id = String(model || '').toLowerCase()

  if (provider === 'anthropic') {
    const fam = modelFamily(model)
    const base = fam && fam.major !== null && fam.major >= 5 ? CLAUDE_5 : isAdaptiveModel(fam) ? CLAUDE_1M : CLAUDE_200K
    const efforts = effortsFor(model)
    const defaultEffort = defaultEffortFor(model)
    return {
      ...base,
      ...(efforts.length ? { reasoning: efforts, ...(defaultEffort ? { defaultEffort } : {}) } : {})
    }
  }

  if (provider === 'xai') {
    if (/grok-4\.[6-9]\b/.test(id)) return GROK_FRONTIER
    if (/grok-4\.5\b/.test(id)) return GROK_45
    if (/grok-4\.20/.test(id)) {
      if (/non-reasoning/.test(id)) return GROK_420_PLAIN
      if (/multi-agent/.test(id)) return GROK_420_PLAIN
      return GROK_420_REASONING
    }
    if (/grok-4\.3\b/.test(id)) return GROK_43
    if (/code.*fast|fast.*code/.test(id)) return GROK_CODE_FAST
    if (/fast/.test(id)) {
      return /non-reasoning/.test(id) ? GROK_FAST_PLAIN : GROK_FAST_REASONING
    }
    return GROK_LEGACY
  }

  if (provider === 'openai') {
    // The ChatGPT-plan preview reports no limits and never accepts
    // `max_output_tokens`, so `maxOutputTokens` below is informational only:
    // the route sends no output cap at all.
    const efforts = openaiEfforts(model)
    return {
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      input: ['text', 'image'],
      ...(efforts.length ? { reasoning: efforts, defaultEffort: 'medium' } : {})
    }
  }

  if (provider === 'antigravity') {
    if (/gemini-.*pro/.test(id)) return GEMINI_PRO
    if (/gemini/.test(id)) return GEMINI_LARGE
    if (/claude/.test(id)) return CLAUDE_1M
    return { contextWindow: 200_000, maxOutputTokens: 32_768, input: ['text'] }
  }

  return { contextWindow: 128_000, maxOutputTokens: 16_384, input: ['text'] }
}

/**
 * Build the harness-facing model entry for one advertised id.
 * @param {string} provider
 * @param {string} id
 * @param {string} [name]
 * @param {{ description?: string, inputModalities?: ('text'|'image')[] }} [extra]
 */
export function modelInfo(provider, id, name, extra = {}) {
  const shape = describe(provider, id)
  return {
    provider,
    id,
    name: name || id,
    ...(extra.description ? { description: extra.description } : {}),
    inputModalities: extra.inputModalities || shape.input
  }
}

/**
 * Pick a guaranteed-valid default effort from `efforts` so `LlmRuntime`'s
 * `INVALID_MODEL_REASONING` invariant can never fire.
 * @param {string[]} efforts
 * @param {string|undefined} preferred
 */
function safeDefaultEffort(efforts, preferred) {
  if (!efforts.length) return undefined
  if (preferred && efforts.includes(preferred)) return preferred
  if (efforts.includes('medium')) return 'medium'
  return efforts[0]
}

/**
 * Build the metadata `resolveModel` returns, merging optional live catalog
 * overrides (contextWindow, reasoning) when supplied by the provider.
 *
 * @param {string} provider
 * @param {string} id
 * @param {string} [name]
 * @param {{ description?: string, contextWindow?: number, maxOutputTokens?: number, reasoning?: { efforts: { id: string, name: string }[], defaultEffort?: string } }} [live]
 */
export function resolvedModelInfo(provider, id, name, live = {}) {
  const shape = describe(provider, id)
  const contextWindow = Number.isInteger(live.contextWindow) && live.contextWindow > 0
    ? live.contextWindow
    : shape.contextWindow
  const maxOutputTokens = Number.isInteger(live.maxOutputTokens) && live.maxOutputTokens > 0
    ? live.maxOutputTokens
    : shape.maxOutputTokens

  let reasoning
  if (live.reasoning && Array.isArray(live.reasoning.efforts) && live.reasoning.efforts.length > 0) {
    const ids = live.reasoning.efforts.map(e => e.id)
    reasoning = {
      efforts: live.reasoning.efforts,
      defaultEffort: safeDefaultEffort(ids, live.reasoning.defaultEffort || shape.defaultEffort)
    }
  } else if (shape.reasoning && shape.reasoning.length > 0) {
    reasoning = {
      efforts: shape.reasoning.map(effort => ({ id: effort, name: effort })),
      defaultEffort: safeDefaultEffort(shape.reasoning, shape.defaultEffort)
    }
  }

  return {
    ...modelInfo(provider, id, name, { description: live.description }),
    context: { contextWindow },
    defaultMaxTokens: maxOutputTokens,
    ...(reasoning ? { reasoning } : {}),
    // The adapter sends later system messages natively on these models, so
    // the agent loop can append a changed prompt instead of rewriting message 0.
    ...(provider === 'anthropic' && supportsMidConversationSystem(id) ? { systemPromptUpdate: 'in-history' } : {})
  }
}
