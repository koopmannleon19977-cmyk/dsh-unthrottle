/**
 * Ready-to-paste client recipes for `unthrottle serve`.
 *
 * Each recipe is self-contained and speaks one of the two wire formats the
 * server implements: Anthropic Messages (`/v1/messages`) or OpenAI compatible
 * chat/completions (`/v1/chat/completions`), except Codex, which needs the
 * Responses API (`/v1/responses`). The key placeholder is replaced only with
 * `--show-key`; the default output is safe to paste into a shared document.
 */

export const KEY_PLACEHOLDER = 'ut_REPLACE_WITH_YOUR_SERVE_KEY'

/** @type {ReadonlyArray<{ id: string, label: string, aliases: readonly string[], format: string }>} */
export const CLIENTS = Object.freeze([
  { id: 'claude-code', label: 'Claude Code (Anthropic Messages)', format: 'shell', aliases: ['claude', 'anthropic'] },
  { id: 'codex', label: 'Codex CLI (Responses API)', format: 'toml', aliases: ['openai-codex'] },
  { id: 'kimi-code', label: 'Kimi Code CLI (Anthropic Messages)', format: 'toml', aliases: ['kimi'] },
  { id: 'opencode', label: 'opencode (OpenAI compatible)', format: 'json', aliases: ['open-code'] },
  { id: 'cline', label: 'Cline (OpenAI compatible)', format: 'shell', aliases: [] },
  { id: 'roo', label: 'Roo Code (OpenAI compatible)', format: 'text', aliases: ['roo-code'] },
  { id: 'continue', label: 'Continue (OpenAI compatible)', format: 'yaml', aliases: ['continue-dev'] },
  { id: 'aider', label: 'Aider (OpenAI compatible)', format: 'shell', aliases: [] }
])

/**
 * @param {string} name
 * @returns {(typeof CLIENTS)[number]|undefined}
 */
export function resolveClient(name) {
  const wanted = String(name || '').trim().toLowerCase()
  return CLIENTS.find(client => client.id === wanted || client.aliases.includes(wanted))
}

/** @returns {string} */
export function clientIds() {
  return CLIENTS.map(client => client.id).join(', ')
}

/**
 * @param {string} clientId
 * @param {{ origin: string, key: string }} options `origin` has no trailing slash,
 *   `key` is either the placeholder or the real serve key
 * @returns {string}
 */
export function printClientConfig(clientId, options) {
  const client = resolveClient(clientId)
  if (!client) throw new Error(`unknown client ${JSON.stringify(clientId)}; known: ${clientIds()}`)
  const origin = String(options.origin).replace(/\/+$/, '')
  const base = `${origin}/v1`
  const key = options.key || KEY_PLACEHOLDER
  // A JSON recipe is pasted into a JSONC file, which takes // comments only.
  const mark = client.format === 'json' ? '//' : '#'
  const header = `${mark} unthrottle serve -> ${client.label}\n${mark} server: ${origin}\n${mark} model: pool/auto (any route id or "provider/model" also works)\n`
  if (client.id === 'claude-code') {
    return `${header}
export ANTHROPIC_BASE_URL=${origin}
export ANTHROPIC_AUTH_TOKEN=${key}
export ANTHROPIC_MODEL=pool/auto
`
  }
  if (client.id === 'codex') {
    return `${header}
# ~/.codex/config.toml
model_provider = "unthrottle"
model = "pool/auto"

[model_providers.unthrottle]
name = "unthrottle"
base_url = "${base}"
wire_api = "responses"
http_headers = { Authorization = "Bearer ${key}" }
`
  }
  if (client.id === 'kimi-code') {
    return `${header}
# ~/.kimi-code/config.toml
[providers.unthrottle]
type = "anthropic"
base_url = "${origin}"
api_key = "${key}"
`
  }
  if (client.id === 'opencode') {
    return `${header}
// opencode.jsonc (comments need the .jsonc name)
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "unthrottle": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "unthrottle",
      "options": {
        "baseURL": "${base}",
        "apiKey": "${key}"
      },
      "models": {
        "pool/auto": { "name": "pool/auto" }
      }
    }
  }
}
`
  }
  if (client.id === 'cline') {
    return `${header}
cline auth -p openai -k ${key} -b ${base} -m pool/auto
`
  }
  if (client.id === 'roo') {
    return `${header}
# Roo Code settings: Provider "OpenAI Compatible"
# Base URL: ${base}
# API key: ${key}
# Model: pool/auto
`
  }
  if (client.id === 'continue') {
    return `${header}
# ~/.continue/config.yaml
models:
  - name: unthrottle
    provider: openai
    model: pool/auto
    apiBase: ${base}
    apiKey: ${key}
`
  }
  return `${header}
export OPENAI_API_BASE=${base}
export OPENAI_API_KEY=${key}
aider --model openai/pool/auto
`
}
