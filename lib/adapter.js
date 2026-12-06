import { Buffer } from 'node:buffer'

import { ProviderError, code, sanitizeSecrets } from './errors.js'
import { acknowledgementMissing } from './compliance.js'
import { BUILD_EDITION, resolveEdition, subscriptionProviders } from './edition.js'
import { describe, modelInfo, resolvedModelInfo } from './catalog.js'
import * as anthropic from './providers/anthropic.js'
import * as antigravity from './providers/antigravity.js'
import * as openai from './providers/openai.js'
import * as xai from './providers/xai.js'

/** @type {Record<string, { displayName: string, listModels: Function, stream: Function }>} */
export const PROVIDERS = { anthropic, xai, openai, antigravity }

/** Default request-image budget per attachment. */
const DEFAULT_IMAGE_POLICY = { width: 1568, height: 1568, maxBytes: 5 * 1024 * 1024 }
/** Claude 4.7+/5.x supports 2576px images natively without server downscale. */
const CLAUDE_HD_IMAGE_POLICY = { width: 2576, height: 2576, maxBytes: 5 * 1024 * 1024 }

/** Decimal megabytes, the unit providers document request limits in. */
const MB = 1_000_000

/**
 * Bytes every documented request ceiling reserves for the prompt text, tool
 * schemas and JSON envelope that the image guard cannot see. The image share is
 * held under `maxRequestBase64Bytes` with this much room left for them.
 */
const REQUEST_TEXT_MARGIN = 1_000_000

/**
 * Documented image limits per route, checked 2026-12-01. `maxBytes` stays the
 * encoded-byte target the attachment service downscales to. `maxImageBytes` is a
 * documented per-image ceiling in decoded bytes, so it exists only where a route
 * documents one; a route without it gets no per-image byte drop, only its
 * request budget. `maxDimension` is the pixel size above which a route rejects
 * an image instead of resizing it; `minImageSize` is the small end, the side and
 * total pixel count below which a route rejects it; `maxImages` and
 * `maxRequestBase64Bytes` bound one request (the documented numbers; hydration
 * keeps REQUEST_TEXT_MARGIN below them). `manyImages` is the stricter per-image
 * size a route applies once a request carries more than `count` images.
 *
 * - Anthropic https://docs.claude.com/en/docs/build-with-claude/vision :
 *   10 MB base64 per image (7,500,000 decoded bytes), 8000x8000 px, 100 images
 *   on a 200k-token model and 600 otherwise, 3000 px per image above 20 images.
 *   The 128 MB Messages request ceiling is
 *   https://docs.anthropic.com/en/api/overview (partner platforms are lower:
 *   Bedrock 20 MB, Google-managed 30 MB).
 * - Google https://ai.google.dev/gemini-api/docs/image-understanding : inline
 *   image data caps the whole request at 20 MB, 3,600 images per request.
 * - Groq https://console.groq.com/docs/vision : a request with an image is
 *   limited to 20 MB; qwen3.8-27b takes 3 images and muse-spark-open 5, so 3 is
 *   the ceiling every documented vision model honours.
 * - Mistral https://docs.mistral.ai/capabilities/vision/ : 10 MB per image,
 *   8 images per request and a rejection above 10000x10000 px.
 * - Fireworks https://docs.fireworks.ai/guides/querying-vision-language-models :
 *   total base64 image payload under 10 MB, at most 120 images per request.
 * - OpenAI https://platform.openai.com/docs/guides/images-vision : 512 MB
 *   payload and 1,500 images per request; it documents no per-image byte
 *   ceiling (its limits are the patch count and the 65,535 px side).
 * - xAI https://docs.grok.com/developers/model-capabilities/images/understanding
 *   (read 2026-12-06, formerly docs.x.ai/docs/guides/image-understanding):
 *   "Maximum image size: 25 MiB per image" (26,214,400 bytes) and "Maximum
 *   number of images: no fixed limit" over JPEG, PNG, WebP and ICO input. The
 *   revision dated 2026-11-26 raised the cap from 20 MiB. The page names no
 *   measurement basis, so the ceiling counts the image's own bytes. Counting the
 *   base64 data URL instead would put the decoded limit at 19,660,800 bytes.
 *   The same list bounds the small end: "Minimum image size: both width and
 *   height at least 8 pixels, and at least 512 pixels in total (for example,
 *   16x32 or 23x23)". An image below that is answered with a 400, so it becomes
 *   placeholder text like one over the ceiling.
 * - OpenRouter documents no fixed limit (the routed model and provider decide),
 *   and Together, the local routes and the uncensored BYOK route publish none, so
 *   those carry no ceiling.
 * - Routes whose descriptor sets `chat.images: false` (Cerebras, Perplexity,
 *   DeepSeek, Z.ai, Zhipu) receive a text placeholder instead of a request image.
 */
const IMAGE_POLICIES = Object.freeze({
  anthropic: Object.freeze({
    maxImageBytes: 7_500_000,
    maxDimension: 8000,
    maxRequestBase64Bytes: 128 * MB,
    manyImages: Object.freeze({ count: 20, dimension: 3000 })
  }),
  google: Object.freeze({ maxImages: 3600, maxRequestBase64Bytes: 20 * MB }),
  groq: Object.freeze({ maxImages: 3, maxRequestBase64Bytes: 20 * MB }),
  mistral: Object.freeze({ maxImageBytes: 10 * MB, maxDimension: 10000, maxImages: 8 }),
  fireworks: Object.freeze({ maxImages: 120, maxRequestBase64Bytes: 10 * MB }),
  openai: Object.freeze({ maxImages: 1500, maxRequestBase64Bytes: 512 * MB }),
  xai: Object.freeze({ maxImageBytes: 25 * 1024 * 1024, minImageSize: Object.freeze({ side: 8, area: 512 }) })
})

/** The documented limits of one route also cover another route id. */
const IMAGE_POLICY_ROUTES = Object.freeze({ antigravity: 'google' })

/** Claude 4.7+/5.x reads 2576px images natively. */
function claudeHighResolution(model) {
  const fam = anthropic.modelFamily(model)
  return Boolean(fam) && ((fam.major !== null && fam.major >= 5) || (fam.major === 4 && (fam.minor ?? 0) >= 7))
}

/**
 * Resolve the request-image policy for a provider/model pair.
 * @param {string} [provider]
 * @param {string} [model]
 * @returns {{ width: number, height: number, maxBytes: number, maxImageBytes?: number,
 *   maxDimension?: number, minImageSize?: { side: number, area: number }, maxImages?: number,
 *   maxRequestBase64Bytes?: number, manyImages?: { count: number, dimension: number } }}
 */
export function imagePolicyFor(provider, model) {
  const dims = provider === 'anthropic' && claudeHighResolution(model) ? CLAUDE_HD_IMAGE_POLICY : DEFAULT_IMAGE_POLICY
  const route = /** @type {Record<string, string>} */ (IMAGE_POLICY_ROUTES)[provider || ''] || provider || ''
  const documented = /** @type {Record<string, { maxImageBytes?: number, maxDimension?: number, minImageSize?: { side: number, area: number }, maxImages?: number, maxRequestBase64Bytes?: number, manyImages?: { count: number, dimension: number } }>} */ (IMAGE_POLICIES)[route]
  if (!documented) return dims
  const policy = { ...dims, ...documented }
  if (provider === 'anthropic') {
    // The API counts images per request: 100 for a 200k-token model, 600 for the
    // larger windows, and the request size ceiling is reached before 600 anyway.
    return { ...policy, maxImages: describe('anthropic', model).contextWindow > 200_000 ? 600 : 100 }
  }
  return policy
}

/**
 * Per-request image limits for one route, the form hydration enforces. The
 * tool-image flags are transport-specific and are added by the adapters.
 * @param {string} [provider]
 * @param {string} [model]
 * @returns {{ maxImageBytes?: number, maxDimension?: number, minImageSize?: { side: number, area: number },
 *   maxImages?: number, maxRequestBase64Bytes?: number, manyImages?: { count: number, dimension: number } }}
 */
export function imageRequestLimitsFor(provider, model) {
  const policy = imagePolicyFor(provider, model)
  return {
    ...(policy.maxImageBytes === undefined ? {} : { maxImageBytes: policy.maxImageBytes }),
    ...(policy.maxDimension === undefined ? {} : { maxDimension: policy.maxDimension }),
    ...(policy.minImageSize === undefined ? {} : { minImageSize: policy.minImageSize }),
    ...(policy.maxImages === undefined ? {} : { maxImages: policy.maxImages }),
    ...(policy.maxRequestBase64Bytes === undefined ? {} : { maxRequestBase64Bytes: policy.maxRequestBase64Bytes }),
    ...(policy.manyImages === undefined ? {} : { manyImages: policy.manyImages })
  }
}

/**
 * Whether a route's wire carries images a tool result holds: `messages` means a
 * `role: 'tool'` message, `results` an inline `tool-result` block. Hub chat,
 * Anthropic Messages and Gemini serialize a tool result as text only; the
 * Responses wire keeps a tool message's images, and the Claude subscription wire
 * keeps both. Counting only what is really sent keeps a screenshot from evicting
 * the turn's own attachment.
 */
export const TOOL_IMAGE_CARRIERS = Object.freeze({
  anthropic: Object.freeze({ messages: true, results: true }),
  antigravity: Object.freeze({ messages: true, results: false }),
  xai: Object.freeze({ messages: true, results: false }),
  openai: Object.freeze({ messages: true, results: false }),
  'openai-chat': Object.freeze({ messages: false, results: false }),
  'anthropic-messages': Object.freeze({ messages: false, results: false }),
  gemini: Object.freeze({ messages: false, results: false }),
  'openai-responses': Object.freeze({ messages: true, results: false })
})

/**
 * @param {string} [route] a provider id or a wire protocol
 * @returns {{ messages: boolean, results: boolean }}
 */
export function toolImageCarriers(route) {
  return TOOL_IMAGE_CARRIERS[/** @type {keyof typeof TOOL_IMAGE_CARRIERS} */ (route || '')]
    || { messages: false, results: false }
}

const CATALOG_TTL_MS = 5 * 60 * 1000
const RETRYABLE_CODES = Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])

/**
 * Build a harness `LlmError`. Some harness releases accept failure codes of
 * their own only through the static `fromFailure`; earlier ones offer just the
 * constructor. Feature-detect instead of assuming either, and keep the same
 * facts either way.
 *
 * @param {any} LlmError the installed harness error class
 * @param {string} message
 * @param {string} failureCode
 * @param {{ status?: number, providerRetryAfterMs?: number, requestId?: string, cause?: unknown }} [opts]
 */
export function llmError(LlmError, message, failureCode, opts = {}) {
  if (typeof LlmError.fromFailure === 'function') {
    /** @type {Record<string, any>} */
    const failure = { message, code: failureCode }
    if (opts.status !== undefined) failure.status = opts.status
    if (opts.providerRetryAfterMs !== undefined) failure.providerRetryAfterMs = opts.providerRetryAfterMs
    if (opts.requestId !== undefined) failure.requestId = opts.requestId
    return LlmError.fromFailure(failure, opts.cause !== undefined ? { cause: opts.cause } : undefined)
  }
  return new LlmError(message, failureCode, opts)
}

/**
 * Clamp an image's requested dimensions/bytes against the provider/model policy.
 * @param {string | undefined} provider
 * @param {string | undefined} model
 * @param {{ width?: number, height?: number, bytes?: number } | undefined} image
 */
export function imageTargetFor(provider, model, image) {
  const policy = imagePolicyFor(provider, model)
  return {
    width: Math.min(image?.width || policy.width, policy.width),
    height: Math.min(image?.height || policy.height, policy.height),
    maxBytes: Math.min(image?.bytes || policy.maxBytes, policy.maxBytes)
  }
}

/** Reasons an image block is replaced by text instead of being sent. */
const IMAGE_OMITTED_TEXT = Object.freeze({
  empty: '[image omitted: the image payload is empty]',
  unreadable: '[image omitted: this provider limits image pixels and this image size could not be read]',
  bytes: '[image omitted: over this provider\'s per-image byte limit]',
  pixels: '[image omitted: over this provider\'s per-image pixel limit]',
  small: '[image omitted: under this provider\'s minimum image size]',
  count: '[image omitted: over this provider\'s images-per-request limit]',
  request: '[image omitted: over this provider\'s per-request image byte budget]'
})

/**
 * @typedef {{ maxImageBytes?: number, maxDimension?: number, minImageSize?: { side: number, area: number },
 *   maxImages?: number, maxRequestBase64Bytes?: number, manyImages?: { count: number, dimension: number },
 *   toolMessageImages?: boolean, toolResultImages?: boolean }} ImageRequestLimits
 */

/**
 * @typedef {{ key: string, bytes?: number, width?: number, height?: number, inline: boolean }} ImageOccurrence
 */

/**
 * True when a content list carries an image block, including one nested in an
 * inline `tool-result` block.
 * @param {readonly any[]} blocks
 */
function hasRequestImage(blocks) {
  return Array.isArray(blocks) && blocks.some(block => block && (block.type === 'image'
    || (block.type === 'tool-result' && hasRequestImage(block.content))))
}

/**
 * A chat attachment reaches the adapter as `{ type: 'image', attachment: ref }`
 * and must leave it as inline bytes, because providers cannot dereference a
 * harness reference. Offloaded images (`block.offloaded === true`) are
 * projected to text placeholders without re-sending bytes, respecting
 * `dsh-compaction-image-offload`. Without the attachment service an attached
 * image degrades to a text placeholder rather than crashing the turn.
 *
 * Image blocks that carry their own bytes (`source.type: 'base64'`, a base64
 * data URL, or a flat `{ mediaType, data }` block) never pass the attachment
 * service, so nothing resizes them and nothing checks them before the request
 * is built. They are measured here against the route's documented per-image
 * ceiling (a route that documents none is not cut per image), and an image the
 * encoder could not bring under its ceiling is replaced as well. A documented
 * minimum size is applied to both kinds, because the encoder clamps an image
 * down and never up. Images nested in an inline `tool-result` block follow the
 * same rules when the wire keeps them. Images a route drops, such as the
 * screenshots in a tool message that every hub protocol serializes as text, are
 * neither measured nor counted.
 *
 * A replacement names the reason and never the bytes. The newest images are
 * kept first - they belong to the current turn - and older ones give way to the
 * per-request count and byte budgets, which reserve REQUEST_TEXT_MARGIN for the
 * prompt text this guard cannot see.
 *
 * @param {readonly any[]} messages
 * @param {{ readImageRequest?: Function } | undefined} attachments
 * @param {AbortSignal} [signal]
 * @param {{ width: number, height: number, maxBytes: number } | ((attachment: any) => { width: number, height: number, maxBytes: number })} [policyOrTarget]
 * @param {ImageRequestLimits} [requestLimits]
 */
export async function hydrateAttachmentImages(messages, attachments, signal, policyOrTarget = DEFAULT_IMAGE_POLICY, requestLimits) {
  if (!Array.isArray(messages) || !messages.some(message => message && hasRequestImage(message.content))) return messages
  const limits = /** @type {ImageRequestLimits | undefined} */ (requestLimits || (policyOrTarget && typeof policyOrTarget === 'object' ? policyOrTarget : undefined))
  const canHydrate = Boolean(attachments && typeof attachments.readImageRequest === 'function')
  const carriesToolMessageImages = limits?.toolMessageImages !== false
  const carriesToolResultImages = limits?.toolResultImages !== false

  const parts = await Promise.all(messages.map(async (message, messageIndex) => {
    if (!message || !Array.isArray(message.content)) return null
    /** @type {ImageOccurrence[]} */
    const found = []
    let changed = false

    /**
     * @param {readonly any[]} blocks
     * @param {number[]} prefix
     * @param {boolean} nested inside an inline `tool-result` block
     * @returns {Promise<any[]>}
     */
    const walk = async (blocks, prefix, nested) => {
      /** @type {any[]} */
      const content = []
      for (const block of blocks) {
        const index = content.length
        const key = `${messageIndex}:${[...prefix, index].join('.')}`
        if (!block) {
          content.push(block)
          continue
        }
        if (block.type === 'image') {
          // A route that serializes a tool result as text never carries these
          // images: leave the block alone, with no attachment read and no
          // request-budget charge.
          const carried = nested
            ? carriesToolResultImages
            : message.role === 'tool' ? carriesToolMessageImages : true
          if (!carried) {
            content.push(block)
            continue
          }
          if (!nested && block.offloaded === true) {
            changed = true
            content.push({ type: 'text', text: '[image offloaded to reduce context]' })
            continue
          }
          if (!nested && block.attachment && canHydrate) {
            try {
              const target = typeof policyOrTarget === 'function' ? policyOrTarget(block.attachment) : policyOrTarget
              const version = await attachments.readImageRequest(block.attachment, target, signal)
              const bytes = version && version.data
              if (!bytes) throw new Error('empty image')
              const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
              changed = true
              content.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: version.mediaType || 'image/jpeg',
                  data: Buffer.from(data).toString('base64')
                }
              })
              found.push({ key, bytes: data.byteLength, width: version.width, height: version.height, inline: false })
            } catch {
              changed = true
              content.push({ type: 'text', text: '[image attachment unavailable in this build]' })
            }
            continue
          }
          // A nested reference is not hydrated: the wire that keeps it replaces
          // it with its own placeholder, so no bytes are sent for it.
          const payload = nested || !block.attachment ? inlineImagePayload(block) : undefined
          content.push(block)
          if (payload) {
            found.push({ key, bytes: payload.bytes, width: payload.width, height: payload.height, inline: true })
          } else if (!block.attachment) {
            // A remote URL has no local bytes; it still counts as an occurrence.
            found.push({ key, inline: false })
          }
          continue
        }
        if (block.type === 'tool-result' && Array.isArray(block.content)) {
          content.push(block)
          await walk(block.content, [...prefix, index], true)
          continue
        }
        content.push(block)
      }
      return content
    }

    return { message, content: await walk(message.content, [], false), found, changed }
  }))

  /** @type {ImageOccurrence[]} */
  const occurrences = []
  for (const part of parts) if (part) for (const occurrence of part.found) occurrences.push(occurrence)

  /** @type {Map<string, string>} */
  const hard = new Map()
  for (const occurrence of occurrences) {
    if (occurrence.bytes === undefined) continue
    // An inline payload with no bytes cannot be sent; the provider would answer
    // with a 400 for a broken image.
    if (occurrence.inline && occurrence.bytes === 0) {
      hard.set(occurrence.key, IMAGE_OMITTED_TEXT.empty)
      continue
    }
    if (limits?.maxImageBytes !== undefined && occurrence.bytes > limits.maxImageBytes) {
      hard.set(occurrence.key, IMAGE_OMITTED_TEXT.bytes)
      continue
    }
    // A hydrated attachment is already the encoder's route-sized version; only
    // bytes that bypass the attachment service can keep an oversized pixel size.
    if (occurrence.inline && limits?.maxDimension !== undefined) {
      // A route with a pixel ceiling takes only an image whose size was read:
      // an unreadable header must not skip the pixel check entirely.
      if (!occurrence.width || !occurrence.height) {
        hard.set(occurrence.key, IMAGE_OMITTED_TEXT.unreadable)
        continue
      }
      if (Math.max(occurrence.width, occurrence.height) > limits.maxDimension) {
        hard.set(occurrence.key, IMAGE_OMITTED_TEXT.pixels)
      }
    }
    // The small end holds for a hydrated attachment as well: the encoder clamps
    // a size down, never up. Without a readable size there is nothing to judge,
    // so the payload stays the provider's call rather than a certain drop.
    if (limits?.minImageSize !== undefined && occurrence.width && occurrence.height
      && (occurrence.width < limits.minImageSize.side || occurrence.height < limits.minImageSize.side
        || occurrence.width * occurrence.height < limits.minImageSize.area)) {
      hard.set(occurrence.key, IMAGE_OMITTED_TEXT.small)
    }
  }

  // The count and byte budgets, then the many-image pixel rule, which reads the
  // images the request keeps rather than ones already replaced. Removing an
  // image frees budget for older ones, so both repeat until they are stable.
  /** @type {Map<string, string>} */
  const manyImages = new Map()
  /** @type {Map<string, string>} */
  let retention = new Map()
  /** @type {ImageOccurrence[]} */
  let retained = []
  for (;;) {
    retention = new Map()
    retained = []
    let base64Chars = 0
    for (let index = occurrences.length - 1; index >= 0; index -= 1) {
      const occurrence = occurrences[index]
      if (hard.has(occurrence.key) || manyImages.has(occurrence.key)) continue
      const encoded = occurrence.bytes === undefined ? 0 : Math.ceil(occurrence.bytes / 3) * 4
      if (limits?.maxImages !== undefined && retained.length + 1 > limits.maxImages) {
        retention.set(occurrence.key, IMAGE_OMITTED_TEXT.count)
        continue
      }
      // The documented ceiling covers the whole request, prompt text included,
      // so the image share plus the text margin is held strictly below it.
      if (limits?.maxRequestBase64Bytes !== undefined
        && base64Chars + encoded + REQUEST_TEXT_MARGIN >= limits.maxRequestBase64Bytes) {
        retention.set(occurrence.key, IMAGE_OMITTED_TEXT.request)
        continue
      }
      retained.push(occurrence)
      base64Chars += encoded
    }
    const rule = limits?.manyImages
    if (!rule || retained.length <= rule.count) break
    let added = false
    for (const occurrence of retained) {
      if (!occurrence.inline || manyImages.has(occurrence.key)) continue
      if (occurrence.width && occurrence.height && Math.max(occurrence.width, occurrence.height) > rule.dimension) {
        manyImages.set(occurrence.key, IMAGE_OMITTED_TEXT.pixels)
        added = true
      }
    }
    if (!added) break
  }

  /** @type {Map<string, string>} */
  const omitted = new Map([...hard, ...retention, ...manyImages])
  if (omitted.size === 0 && !parts.some(part => part && part.changed)) return messages

  /**
   * @param {readonly any[]} blocks
   * @param {number} messageIndex
   * @param {number[]} prefix
   * @returns {any[]}
   */
  const render = (blocks, messageIndex, prefix) => blocks.map((block, index) => {
    const reason = omitted.get(`${messageIndex}:${[...prefix, index].join('.')}`)
    if (reason) return { type: 'text', text: reason }
    if (block && block.type === 'tool-result' && Array.isArray(block.content)) {
      return { ...block, content: render(block.content, messageIndex, [...prefix, index]) }
    }
    return block
  })
  return parts.map((part, messageIndex) => {
    if (!part) return messages[messageIndex]
    if (!part.changed && !part.found.some(occurrence => omitted.has(occurrence.key))) return part.message
    return { ...part.message, content: render(part.content, messageIndex, []) }
  })
}

/**
 * How much of an inline payload is decoded to read its dimensions. A JPEG may
 * put its SOF behind a large EXIF block, so this is far more than one small
 * slice; a header that still does not fit is unreadable and fails closed. The
 * scan always starts at the payload's first characters, however large it is.
 */
const IMAGE_HEADER_SCAN_BYTES = 256 * 1024
/** Base64 characters that carry IMAGE_HEADER_SCAN_BYTES. */
const IMAGE_HEADER_CHARS = Math.ceil(IMAGE_HEADER_SCAN_BYTES / 3) * 4

/**
 * Decoded byte count of a base64 payload without decoding or copying it: the
 * raw length formula minus its trailing padding, plus the bytes an unpadded
 * tail carries (2 characters hold 1 byte, 3 hold 2). It is exact for a
 * canonical payload, padded or not, and an upper bound while the string still
 * carries whitespace, so a route's documented ceiling is never exceeded by an
 * underestimate.
 * @param {string} base64
 * @returns {number}
 */
export function base64Bytes(base64) {
  let padding = 0
  for (let index = base64.length - 1; index >= 0 && base64[index] === '='; index -= 1) padding += 1
  const tail = base64.length % 4
  const unpadded = tail === 2 ? 1 : tail === 3 ? 2 : 0
  // Padding only shortens a complete final group; surplus or misplaced '='
  // must never make a malformed payload look smaller than it is.
  return Math.max(0, Math.floor(base64.length / 4) * 3 + unpadded - (tail === 0 ? Math.min(2, padding) : 0))
}

/**
 * Byte count and pixel size of an image block that carries its own payload
 * instead of a durable attachment reference. A remote URL has no local bytes to
 * measure and yields `undefined`.
 * @param {any} block
 * @returns {{ bytes: number, width?: number, height?: number } | undefined}
 */
function inlineImagePayload(block) {
  const source = block && block.source ? block.source : block
  /** @type {string|undefined} */
  let base64
  if (source && source.type === 'base64' && typeof source.data === 'string') {
    base64 = source.data
  } else if (source && typeof source.url === 'string' && /^data:[^,]*;base64,/i.test(source.url.trim())) {
    base64 = source.url.trim().slice(source.url.trim().indexOf(',') + 1)
  } else if (typeof block?.data === 'string') {
    base64 = block.data
  }
  if (base64 === undefined) return undefined
  if (!/\S/.test(base64)) return { bytes: 0 }
  // Both steps avoid copying the payload: the size comes from the length, and
  // the header from a bounded slice at the start, whatever the payload's size.
  // A valid multi-megabyte image therefore still has its dimensions read.
  const header = Buffer.from(base64.slice(0, IMAGE_HEADER_CHARS).replace(/\s+/g, ''), 'base64')
  return { bytes: base64Bytes(base64), ...imagePixelSize(header) }
}

/**
 * Intrinsic size from the header of a PNG, GIF, WebP or JPEG payload. A format
 * this does not read, or a truncated header, yields `{}` and leaves the payload
 * to the provider.
 * @param {Buffer} bytes
 * @returns {{ width?: number, height?: number }}
 */
function imagePixelSize(bytes) {
  try {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    if (bytes.length >= 10 && bytes.subarray(0, 3).toString('latin1') === 'GIF') {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
    }
    if (bytes.length >= 30 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
      const kind = bytes.subarray(12, 16).toString('latin1')
      if (kind === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
      if (kind === 'VP8L' && bytes.length >= 25) {
        const bits = bytes.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
      if (kind === 'VP8X') {
        return {
          width: (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1,
          height: (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1
        }
      }
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2
      while (offset + 9 <= bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1
          continue
        }
        const marker = bytes[offset + 1]
        if (marker === 0xff) {
          offset += 1
          continue
        }
        if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2
          continue
        }
        const length = bytes.readUInt16BE(offset + 2)
        if (length < 2) return {}
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
        }
        offset += 2 + length
      }
    }
  } catch {
    // A malformed header stays the provider's call.
  }
  return {}
}

/** Map our stable codes onto the harness retry vocabulary. */
export const LLM_CODES = {
  [code.NO_CREDENTIAL]: 'AUTH',
  [code.AUTH]: 'AUTH',
  [code.RATE_LIMIT]: 'RATE_LIMIT',
  [code.QUOTA]: 'QUOTA',
  [code.SERVER]: 'SERVER',
  [code.TIMEOUT]: 'TIMEOUT',
  [code.TRANSPORT]: 'TRANSPORT',
  [code.EMPTY_RESPONSE]: 'EMPTY_RESPONSE',
  [code.PROTOCOL]: 'MALFORMED_RESPONSE',
  [code.UNSUPPORTED]: 'MALFORMED_RESPONSE',
  [code.ABORTED]: 'ABORTED'
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function harnessCode(error) {
  if (error instanceof ProviderError) return LLM_CODES[error.code] || 'TRANSPORT'
  if (error && typeof error === 'object') {
    if (('name' in error && error.name === 'TimeoutError') || ('code' in error && error.code === 'TIMEOUT')) return 'TIMEOUT'
    if ('name' in error && error.name === 'AbortError') return 'ABORTED'
  }
  return 'TRANSPORT'
}

/**
 * Build an immutable retry policy matching `@deepseek-ai/dsh-llm/retry-policy`.
 * Auth, quota, and 4xx request defects are deliberately excluded from retries;
 * Antigravity uses a lower retry cap to stay conservative with Google's limits.
 *
 * @param {string} provider
 */
export function retryPolicyFor(provider) {
  return Object.freeze({
    mode: 'normal',
    // Google and OpenAI plan windows are shared across apps, so both routes
    // retry less aggressively than Claude.
    maxRetries: provider === 'antigravity' || provider === 'openai' ? 2 : 4,
    retryableCodes: RETRYABLE_CODES,
    initialDelayMs: 1000,
    maxDelayMs: 30_000,
    jitterRatio: 0.2
  })
}

/**
 * Providers that are switched on in the row's config. `enabled: false` keeps a
 * route out of the picker; a missing entry stays off too.
 *
 * @param {{ providers?: Record<string, { enabled?: boolean }>, edition?: 'private'|'public' }} [config]
 * @returns {string[]}
 */
export function enabledProviders(config) {
  const entries = (config && config.providers) || {}
  const edition = resolveEdition(BUILD_EDITION, config?.edition)
  return Object.keys(PROVIDERS).filter(provider => {
    // The public build has no Claude subscription route at all, whatever the config says.
    if (!subscriptionProviders([provider], edition).length) return false
    const entry = entries[provider]
    return Boolean(entry) && entry.enabled !== false
  })
}

/**
 * Of the enabled providers, the ones that actually have a grant. A route without
 * a grant is not registered: it would fail every call instead of being absent.
 *
 * A consumer-plan provider whose acknowledgement the row is missing is not
 * registered either; `needsAck` names it so the caller can print the exact
 * config line. The hub preset route is gated by the same acknowledgement.
 *
 * @param {{ has(provider: string): Promise<boolean> }} store
 * @param {{ providers?: Record<string, { enabled?: boolean }>, compliance?: { acknowledged?: unknown } }} [config]
 * @returns {Promise<{ withGrant: string[], withoutGrant: string[], needsAck: string[] }>}
 */
export async function routeSelection(store, config) {
  const withGrant = []
  const withoutGrant = []
  const needsAck = []
  for (const provider of enabledProviders(config)) {
    if (acknowledgementMissing(provider, config)) {
      needsAck.push(provider)
      continue
    }
    if (await store.has(provider)) withGrant.push(provider)
    else withoutGrant.push(provider)
  }
  return { withGrant, withoutGrant, needsAck }
}

/**
 * The prompt-cache lifetime for one Claude request. `auto` follows Claude
 * Code on a subscription: one hour for conversation turns, five minutes for
 * auxiliary requests (titles, compaction) that a harness marks with a purpose.
 *
 * @param {'auto'|'5m'|'1h'|undefined} setting
 * @param {string|undefined} purpose
 * @returns {'5m'|'1h'}
 */
export function resolveCacheTtl(setting, purpose) {
  if (setting === '1h' || setting === '5m') return setting
  if (setting === 'auto') return purpose ? '5m' : '1h'
  return '5m'
}

const RATE_LIMIT_WARN_UTILIZATION = 0.9

/**
 * A warning for the Claude plan's unified rate-limit headers, or `undefined`
 * while the plan is comfortably within its limits. Header names differ by plan
 * state, so every `*-utilization` value and the overall `status` are read.
 *
 * @param {Record<string, string>} headers lower-case `anthropic-ratelimit-unified-*` headers
 * @returns {string|undefined}
 */
export function rateLimitWarning(headers) {
  const prefix = 'anthropic-ratelimit-unified-'
  const status = headers[`${prefix}status`]
  let worst
  for (const [name, value] of Object.entries(headers)) {
    if (!name.startsWith(prefix) || !name.endsWith('-utilization')) continue
    const share = Number(value)
    if (!Number.isFinite(share)) continue
    if (!worst || share > worst.share) worst = { window: name.slice(prefix.length, -'-utilization'.length) || 'plan', share }
  }
  const parts = []
  if (status && status !== 'allowed') parts.push(`status ${status}`)
  if (worst && worst.share >= RATE_LIMIT_WARN_UTILIZATION) parts.push(`${worst.window} window at ${Math.round(worst.share * 100)}%`)
  if (parts.length === 0) return undefined
  const reset = headers[`${prefix}reset`]
  const resetAt = reset && Number.isFinite(Number(reset)) ? `, resets ${new Date(Number(reset) * 1000).toISOString()}` : ''
  return `Claude plan usage: ${parts.join(', ')}${resetAt}`
}

/**
 * Build the adapter class around the harness base classes. The indirection keeps
 * every piece of request/response logic testable without the harness packages:
 * the tests pass stand-ins for `LlmAdapter` and `LlmError`.
 *
 * @param {{ LlmAdapter: any, LlmError: any, attributionHeaders?: () => Record<string, string>,
 *   resolveAttachments?: () => { readImageRequest?: Function } | undefined }} base
 */
export function createAboAdapterClass({ LlmAdapter, LlmError, attributionHeaders, resolveAttachments }) {
  /**
   * Translate a provider error into a harness `LlmError` carrying validated
   * serializable facts (`status`, `providerRetryAfterMs`, `requestId`, `cause`).
   *
   * @param {unknown} error
   * @returns {never}
   */
  function rethrow(error) {
    if (error instanceof LlmError) throw error
    if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') throw error
    if (error instanceof ProviderError) {
      if (error.code === code.ABORTED && error.cause && typeof error.cause === 'object' && 'name' in error.cause && error.cause.name === 'AbortError') {
        throw error.cause
      }
      /** @type {Record<string, any>} */
      const opts = {}
      if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
        opts.status = error.status
      }
      if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
        opts.providerRetryAfterMs = error.retryAfterMs
      }
      if (typeof error.requestId === 'string' && error.requestId.length > 0) {
        opts.requestId = error.requestId
      }
      if (error.cause !== undefined) opts.cause = error.cause

      const message = error.body ? `${error.message}: ${error.body}` : error.message
      const failure = llmError(LlmError, message, harnessCode(error), opts)
      // Keep non-breaking convenience properties for callers/tests inspecting the Error directly.
      if (opts.status !== undefined && failure.status === undefined) failure.status = opts.status
      if (opts.providerRetryAfterMs !== undefined && failure.retryAfterMs === undefined) failure.retryAfterMs = opts.providerRetryAfterMs
      if (error.validationUrl) failure.validationUrl = error.validationUrl
      throw failure
    }
    const message = sanitizeSecrets(error instanceof Error ? error.message : String(error), 300)
    throw llmError(LlmError, message || 'LLM adapter failed', harnessCode(error))
  }

  class AboAdapter extends LlmAdapter {
    /**
     * @param {import('./credentials.js').GrantStore} store
     * @param {{ fetchImpl?: typeof fetch, catalogTtlMs?: number, now?: () => number,
     *   edition?: 'private'|'public',
     *   claudeThinkingDisplay?: 'summarized'|'omitted', claudeCacheTtl?: 'auto'|'5m'|'1h',
     *   onRateLimit?: (provider: string, headers: Record<string, string>) => void,
     *   onCacheReport?: (account: string, report: any) => void,
     *   secondBreakpoint?: (account: string, model: string) => boolean,
     *   onSecondBreakpointRejected?: (account: string, model: string, reason: string) => void,
     *   onUsage?: (provider: string, model: string, usage: any, extra: { cacheTtl?: '5m'|'1h', cacheWriteSplit?: { m5: number, h1: number }, sessionId?: string, client?: string }) => void }} [options]
     */
    constructor(store, options = {}) {
      super()
      this.store = store
      this.fetchImpl = options.fetchImpl || fetch
      this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS
      this.now = options.now || Date.now
      this.edition = options.edition
      this.claudeThinkingDisplay = options.claudeThinkingDisplay
      this.claudeCacheTtl = options.claudeCacheTtl
      this.onRateLimit = options.onRateLimit
      this.onCacheReport = options.onCacheReport
      this.secondBreakpoint = options.secondBreakpoint
      this.onSecondBreakpointRejected = options.onSecondBreakpointRejected
      this.onUsage = options.onUsage
      /** @type {Map<string, { at: number, raw: any[], infos: any[] }>} */
      this.catalogCache = new Map()
    }

    /**
     * Persist an account-level policy block so the provider sends nothing
     * more until the human signs in again. Storing the block must not hide
     * the original failure.
     * @param {string} provider
     * @param {unknown} error
     */
    async recordBlock(provider, error) {
      if (!(error instanceof ProviderError) || !error.blockReason) return
      try {
        await this.store.block(provider, { reason: error.blockReason })
      } catch {
        // The request already failed with the provider's own explanation.
      }
    }

    /** @param {string} provider */
    providerInfo(provider) {
      const module = PROVIDERS[provider]
      return { id: provider, name: module ? module.displayName : provider }
    }

    /** @param {string} provider */
    providerRetryPolicy(provider) {
      return retryPolicyFor(provider)
    }

    /**
     * Report the exact image dimensions and byte cap used during hydration so
     * the harness token meter agrees with what goes over the wire.
     *
     * @param {string} provider
     * @param {string} model
     * @param {{ width: number, height: number, bytes: number }} image
     */
    imageRequestTarget(provider, model, image) {
      return imageTargetFor(provider, model, image)
    }

    /**
     * Report the per-request image limits and the tool images this provider's
     * wire carries, so hydration sends nothing a provider rejects as an
     * oversized request and does not count images it never sees.
     * @param {string} provider
     * @param {string} model
     * @returns {{ maxImageBytes?: number, maxDimension?: number, minImageSize?: { side: number, area: number },
     *   maxImages?: number, maxRequestBase64Bytes?: number, manyImages?: { count: number, dimension: number },
     *   toolMessageImages: boolean, toolResultImages: boolean }}
     */
    imageRequestLimits(provider, model) {
      const carriers = toolImageCarriers(provider)
      return {
        ...imageRequestLimitsFor(provider, model),
        toolMessageImages: carriers.messages,
        toolResultImages: carriers.results
      }
    }

    /**
     * @param {string} provider
     * @param {AbortSignal} [signal]
     */
    async listModels(provider, signal) {
      const module = PROVIDERS[provider]
      if (!module) return []
      signal?.throwIfAborted?.()

      const cached = this.catalogCache.get(provider)
      if (cached && this.now() - cached.at < this.catalogTtlMs) {
        return cached.infos
      }

      const headers = typeof attributionHeaders === 'function' ? attributionHeaders() : undefined
      const fetchCatalog = async (rejectedAccess) => {
        const grant = await this.store.fresh(provider, rejectedAccess ? { force: true, rejectedAccess, signal } : { signal })
        try {
          return await module.listModels(grant.access, this.fetchImpl, { ...(headers ? { headers } : {}), ...(this.edition ? { edition: this.edition } : {}), ...(grant.issuer ? { issuer: grant.issuer } : {}), signal })
        } catch (error) {
          if (error instanceof ProviderError && error.status === 401) error.rejectedAccess = grant.access
          throw error
        }
      }

      try {
        let raw
        try {
          raw = await fetchCatalog(undefined)
        } catch (error) {
          if (error instanceof ProviderError && error.status === 401 && error.rejectedAccess && !signal?.aborted) {
            raw = await fetchCatalog(error.rejectedAccess)
          } else {
            await this.recordBlock(provider, error)
            throw error
          }
        }
        const infos = raw.map(model => modelInfo(provider, model.id, model.name, { description: model.description }))
        this.catalogCache.set(provider, { at: this.now(), raw, infos })
        return infos
      } catch (error) {
        if (cached && !signal?.aborted) return cached.infos
        rethrow(error)
      }
    }

    /**
     * @param {string} provider
     * @param {string} model
     * @param {AbortSignal} [signal]
     */
    async resolveModel(provider, model, signal) {
      signal?.throwIfAborted?.()
      if (!PROVIDERS[provider]) rethrow(new ProviderError(`unknown provider ${provider}`, code.UNSUPPORTED))
      const cached = this.catalogCache.get(provider)
      const live = cached?.raw?.find(entry => entry && entry.id === model)
      return resolvedModelInfo(provider, model, live?.name, live || {})
    }

    /**
     * @param {any} options
     */
    async *stream(options) {
      const module = PROVIDERS[options.provider]
      if (!module) rethrow(new ProviderError(`unknown provider ${options.provider}`, code.UNSUPPORTED))

      const headers = typeof attributionHeaders === 'function' ? attributionHeaders() : undefined
      const attachments = typeof resolveAttachments === 'function' ? resolveAttachments() : undefined
      const messages = await hydrateAttachmentImages(
        options.messages,
        attachments,
        options.signal,
        (attachment) => this.imageRequestTarget(options.provider, options.model, attachment),
        this.imageRequestLimits(options.provider, options.model)
      )
      const sessionId = options.sessionId || options.session_id || options.conversationId
      const claude = options.provider === 'anthropic'
      // Every route reports the rate-limit headers it answers with; the usage
      // tracker decides what it can parse (Claude unified, xAI/ChatGPT generic).
      const onRateLimit = typeof this.onRateLimit === 'function'
        ? (/** @type {Record<string, string>} */ rateHeaders) => this.onRateLimit(options.provider, rateHeaders)
        : undefined

      /** @type {string | undefined} */
      let rejectedAccess
      // The provider's own 5m/1h split of this call's cache writes, when it
      // reported one: statistics only, never part of the harness usage chunk.
      /** @type {{ m5: number, h1: number } | undefined} */
      let writeSplit
      for (let attempt = 0; attempt < 2; attempt += 1) {
        writeSplit = undefined
        let grant
        try {
          grant = await this.store.fresh(options.provider, { ...(rejectedAccess ? { force: true, rejectedAccess } : {}), signal: options.signal })
        } catch (error) {
          rethrow(error)
        }

        let yielded = false
        try {
          for await (const chunk of module.stream({
            access: grant.access,
            model: options.model,
            system: options.system,
            messages,
            tools: options.tools,
            maxTokens: options.maxTokens,
            temperature: options.temperature,
            stop: options.stop,
            reasoningEffort: options.reasoningEffort,
            ...(sessionId ? { sessionId } : {}),
            ...(options.purpose ? { purpose: options.purpose } : {}),
            ...(grant.subject ? { accountId: grant.subject } : {}),
            ...(grant.issuer ? { issuer: grant.issuer } : {}),
            ...(claude && this.claudeThinkingDisplay ? { thinkingDisplay: this.claudeThinkingDisplay } : {}),
            ...(claude ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {}),
            ...(claude && typeof this.onCacheReport === 'function'
              ? {
                  onCacheReport: (/** @type {any} */ report) => {
                    if (report?.writeSplit) writeSplit = report.writeSplit
                    this.onCacheReport?.(options.provider, { ...report, ...(sessionId ? { sessionId } : {}), ...(options.purpose ? { purpose: options.purpose } : {}) })
                  }
                }
              : {}),
            ...(claude && typeof this.secondBreakpoint === 'function'
              ? {
                  secondBreakpoint: this.secondBreakpoint(options.provider, options.model) === true,
                  ...(typeof this.onSecondBreakpointRejected === 'function'
                    ? { onSecondBreakpointRejected: (/** @type {string} */ reason) => this.onSecondBreakpointRejected?.(options.provider, options.model, reason) }
                    : {})
                }
              : {}),
            ...(this.edition ? { edition: this.edition } : {}),
            ...(onRateLimit ? { onRateLimit } : {}),
            signal: options.signal,
            fetchImpl: this.fetchImpl,
            ...(headers ? { headers } : {})
          })) {
            yielded = true
            if (chunk && chunk.type === 'usage' && chunk.usage && typeof this.onUsage === 'function') {
              try {
                this.onUsage(options.provider, options.model, chunk.usage, {
                  ...(claude ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {}),
                  ...(writeSplit ? { cacheWriteSplit: writeSplit } : {}),
                  ...(sessionId ? { sessionId } : {}),
                  client: options.client || 'dsh',
                  ...(options.purpose ? { purpose: options.purpose } : {})
                })
              } catch {
                // statistics only
              }
            }
            yield chunk
          }
          return
        } catch (error) {
          if (attempt === 0 && !yielded && !options.signal?.aborted && error instanceof ProviderError && error.status === 401) {
            rejectedAccess = grant.access
            continue
          }
          await this.recordBlock(options.provider, error)
          rethrow(error)
        }
      }
    }
  }

  return AboAdapter
}
