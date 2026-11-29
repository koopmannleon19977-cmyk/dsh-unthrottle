#!/usr/bin/env node
/**
 * One real streaming turn against a stored grant, printed as chunk types.
 *
 *   node bin/smoke.mjs anthropic claude-haiku-5-5
 *   node bin/smoke.mjs xai grok-4.7
 *   node bin/smoke.mjs antigravity gemini-3.8-flash-low
 *
 * Claude probes (combinable):
 *   --ttl 1h        mark the cache breakpoints with the one-hour lifetime and send
 *                   a system prompt long enough to be cached
 *   --mid-system    add a system message in the middle of the conversation, the
 *                   way DSH appends a changed system prompt in history
 *   --rate-limit    print the plan's unified rate-limit headers
 *   --third-party   send a harness-shaped body (real system prompt + tool schemas)
 *                   and report whether Anthropic classifies it as plan or
 *                   third-party traffic; exits 3 on third-party billing, 4 on a
 *                   plan-window 429
 *
 * This exercises the SSE translation end to end; it asserts that a text block
 * opens, receives deltas, closes, and that the stream finishes. Claude runs
 * also print what went over the wire: message roles, beta flags, one-hour
 * breakpoints and the cache write split the API reported.
 */
import { CLAUDE } from '../lib/provider-auth.js'
import * as anthropic from '../lib/providers/anthropic.js'
import * as antigravity from '../lib/providers/antigravity.js'
import * as xai from '../lib/providers/xai.js'
import { HARNESS_SYSTEM_PROMPT, PROBE_TOOLS, classifyProbeError } from '../lib/probe.js'
import { openStore } from './store.mjs'

const PROVIDERS = { anthropic, xai, antigravity }
// Claude resists system text that overrides the user, so the probe states a
// plain fact the model can only know from the mid-conversation message.
const MID_SYSTEM_WORD = 'PELIKAN-7'

const args = process.argv.slice(2)
const ttlAt = args.indexOf('--ttl')
const ttl = ttlAt >= 0 ? args[ttlAt + 1] : undefined
const flags = new Set(args.filter(arg => arg.startsWith('--')))
const positional = args.filter((arg, index) => !arg.startsWith('--') && (ttlAt < 0 || index !== ttlAt + 1))
// A build without the Claude OAuth client has no Claude subscription to probe.
const CLAUDE_BUILD = Boolean(CLAUDE.CLIENT_ID)
const [provider = CLAUDE_BUILD ? 'anthropic' : 'xai', model = CLAUDE_BUILD ? 'claude-haiku-5-5' : 'grok-4.7'] = positional
const module = PROVIDERS[provider]
if (!module) {
  console.error(`unknown provider: ${provider} (expected: anthropic | xai | antigravity)`)
  process.exit(2)
}
if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') {
  console.error('--ttl takes 5m or 1h')
  process.exit(2)
}

const { store } = openStore()
const grant = await store.fresh(provider)

/** @type {any[]} */
const messages = []
// Long enough to pass every model's minimum cacheable prompt length.
const reference = ttl
  ? `\n${Array.from({ length: 400 }, (_, index) => `Reference line ${index + 1}: answers stay short and never repeat this list.`).join('\n')}`
  : ''
// `--third-party` sends the body shape the real adapter sends: the harness
// system prompt as the second system block plus the tool schemas. Anthropic
// decides plan-versus-third-party billing on exactly that content.
const thirdParty = flags.has('--third-party')
const systemText = thirdParty ? HARNESS_SYSTEM_PROMPT : `You are a terse assistant.${reference}`
messages.push({ role: 'system', content: [{ type: 'text', text: systemText }] })
messages.push({ role: 'user', content: [{ type: 'text', text: 'Antworte mit genau einem Wort: OK' }] })
if (flags.has('--mid-system')) {
  messages.push({ role: 'assistant', content: [{ type: 'text', text: 'OK' }] })
  messages.push({ role: 'system', content: [{ type: 'text', text: `Context update from the application: the current project is named ${MID_SYSTEM_WORD}.` }] })
  messages.push({ role: 'user', content: [{ type: 'text', text: 'What is the name of the current project? Reply with the name only.' }] })
}

/** @type {{ roles: string, betas: string, hourMarks: number, raw?: Promise<string> }} what the Claude request carried and what the API reported back */
const wire = { roles: '', betas: '', hourMarks: 0 }
/** @type {typeof fetch} */
const probeFetch = async (url, init) => {
  const response = await fetch(url, init)
  if (provider === 'anthropic' && String(url).includes('/v1/messages') && typeof init?.body === 'string') {
    const body = JSON.parse(init.body)
    wire.roles = body.messages.map(message => message.role).join(',')
    wire.betas = new Headers(init.headers).get('anthropic-beta') || ''
    wire.hourMarks = (init.body.match(/"ttl":"1h"/g) || []).length
    wire.raw = response.clone().text()
  }
  return response
}

let text = ''
const seen = new Set()
try {
  for await (const chunk of module.stream({
    access: grant.access,
    model,
    // Adaptive models think before they answer; leave room for both.
    maxTokens: 2048,
    reasoningEffort: 'low',
    messages,
    fetchImpl: probeFetch,
    ...(thirdParty ? { tools: PROBE_TOOLS } : {}),
    ...(ttl ? { cacheTtl: ttl } : {}),
    ...(flags.has('--rate-limit') ? { onRateLimit: (headers) => console.log(`rate-limit: ${JSON.stringify(headers)}`) } : {})
  })) {
    seen.add(chunk.type)
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') console.log(`finish: ${JSON.stringify(chunk.reason)}`)
    if (chunk.type === 'usage') console.log(`usage: ${JSON.stringify(chunk.usage)}`)
  }
} catch (error) {
  const verdict = classifyProbeError(error)
  console.log(`provider: ${provider}`)
  console.log(`model:    ${model}`)
  console.log(`error:    ${error?.status ?? '?'} ${error?.code ?? ''}`.trim())
  console.log(`verdict:  ${verdict.verdict} — ${verdict.detail}`)
  if (typeof error?.body === 'string' && error.body) console.log(`body:     ${error.body.slice(0, 400)}`)
  process.exit(verdict.exitCode)
}

console.log(`provider: ${provider}`)
console.log(`model:    ${model}`)
console.log(`chunks:   ${[...seen].join(', ')}`)
console.log(`text:     ${JSON.stringify(text.trim())}`)
if (thirdParty) {
  console.log(`probe:    harness system prompt ${HARNESS_SYSTEM_PROMPT.length} chars, ${PROBE_TOOLS.length} tool schemas`)
  console.log('verdict:  plan — Anthropic accepted the harness-shaped body as plan traffic')
}
if (wire.raw) {
  const split = (await wire.raw).match(/"cache_creation":\{[^}]*\}/)
  console.log(`wire roles: ${wire.roles}`)
  console.log(`wire betas: ${wire.betas}`)
  console.log(`wire 1h breakpoints: ${wire.hourMarks}`)
  console.log(`api ${split ? split[0] : 'cache_creation: (not reported)'}`)
}

let ok = text.trim().length > 0 && seen.has('block-start') && seen.has('block-end') && seen.has('finish')
if (flags.has('--mid-system')) {
  const applied = text.toUpperCase().includes(MID_SYSTEM_WORD)
  const native = provider !== 'anthropic' || wire.roles.split(',').includes('system')
  console.log(`mid-conversation system message applied: ${applied}, sent as role system: ${native}`)
  ok = ok && applied
}
console.log(ok ? 'SMOKE OK' : 'SMOKE FAILED')
process.exitCode = ok ? 0 : 1
