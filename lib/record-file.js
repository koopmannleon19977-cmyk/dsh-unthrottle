/**
 * File-backed RecordBackend over a DSH credentials document
 * (`$DSH_HOME/.credentials.yaml`, version 1), mirroring
 * `@deepseek-ai/dsh-credentials-local`: every write is a read-edit-commit
 * cycle under the cross-process writer lock, edits the parsed Document so
 * comments and foreign entries survive, and commits atomically with 0600.
 * Reads are lock-free. `yaml` is injected so this module stays dependency-free.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from './vendor/dsh-atomic-write.js'

const DOCUMENT_VERSION = 1
const KEY = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/
const REF = /^[A-Za-z_][A-Za-z0-9_]*$/
const PREFIX = 'record-file'

/** Report a parse failure by code and position only: the parser's message quotes the source line, which may hold a secret. */
function describeYamlError(error) {
  const at = error.linePos?.[0]
  return `${error.code}${at === undefined ? '' : ` at line ${at.line}, column ${at.col}`}`
}

function assertKey(key) {
  if (typeof key !== 'string' || !KEY.test(key)) throw new TypeError(`${PREFIX}: invalid record key "${String(key).slice(0, 80)}"`)
}

function assertRef(name) {
  if (typeof name !== 'string' || !REF.test(name)) throw new TypeError(`${PREFIX}: invalid ref name "${String(name).slice(0, 80)}"`)
}

function assertJsonValue(where, value, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return
    throw new TypeError(`${PREFIX}: ${where} holds a non-finite number`)
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new TypeError(`${PREFIX}: ${where} is cyclic`)
    if (Object.getPrototypeOf(value) === Object.prototype || Array.isArray(value)) {
      seen.add(value)
      for (const nested of Object.values(value)) assertJsonValue(where, nested, seen)
      seen.delete(value)
      return
    }
  }
  throw new TypeError(`${PREFIX}: ${where} holds a value JSON cannot represent`)
}

function assertRecord(key, record) {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new TypeError(`${PREFIX}: record "${key}" must be an object`)
  }
  if (record.kind === 'grant') {
    for (const field of Object.keys(record)) {
      if (field !== 'kind' && field !== 'payload') throw new TypeError(`${PREFIX}: record "${key}" has unknown field "${field}"`)
    }
    if (!('payload' in record) || record.payload === undefined) throw new TypeError(`${PREFIX}: record "${key}" has no payload`)
    assertJsonValue(`record "${key}" payload`, record.payload, new Set())
    return
  }
  if (record.kind === 'api-key') {
    for (const field of Object.keys(record)) {
      if (field !== 'kind' && field !== 'key' && field !== 'env') throw new TypeError(`${PREFIX}: record "${key}" has unknown field "${field}"`)
    }
    if (record.key !== undefined && (typeof record.key !== 'string' || record.key.length === 0)) {
      throw new TypeError(`${PREFIX}: record "${key}" has an empty or non-string key; omit the field instead`)
    }
    if (record.env !== undefined) {
      if (typeof record.env !== 'object' || record.env === null || Array.isArray(record.env)) {
        throw new TypeError(`${PREFIX}: record "${key}" env must be an object`)
      }
      for (const [name, value] of Object.entries(record.env)) {
        if (!REF.test(name)) throw new TypeError(`${PREFIX}: record "${key}" has invalid env name "${name.slice(0, 80)}"`)
        if (typeof value !== 'string') throw new TypeError(`${PREFIX}: record "${key}" env "${name}" must be a string`)
      }
    }
    return
  }
  throw new TypeError(`${PREFIX}: record "${key}" has unknown kind`)
}

/**
 * @param {{ path: string, yaml: typeof import('yaml'), lockWaitMs?: number }} options
 */
export function createFileRecordBackend({ path, yaml, lockWaitMs = 30_000 }) {
  /** Current file text, or undefined while the file does not exist. */
  async function readText() {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  /** Parse and admit the document; refuses a non-empty one without version 1. */
  function parse(text) {
    const document = yaml.parseDocument(text, { prettyErrors: true, uniqueKeys: true })
    if (document.errors.length > 0) {
      throw new Error(`${PREFIX}: invalid document at ${path}: ${document.errors.map(describeYamlError).join('; ')}`)
    }
    const root = document.toJS() ?? {}
    if (typeof root !== 'object' || Array.isArray(root)) throw new TypeError(`${PREFIX}: ${path} must be a mapping`)
    const keys = Object.keys(root)
    if (keys.length > 0) {
      if (!('version' in root)) throw new Error(`${PREFIX}: ${path} has no \`version\`; refusing to touch it`)
      if (root.version !== DOCUMENT_VERSION) {
        throw new Error(`${PREFIX}: ${path} declares version ${JSON.stringify(root.version)}; this build reads version ${DOCUMENT_VERSION}`)
      }
    }
    return root
  }

  async function readRoot() {
    const text = await readText()
    return text === undefined ? {} : parse(text)
  }

  /** Run one locked read-edit-commit cycle; `edit(root)` returns { write, result, apply }. */
  async function write(edit) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    return withFileLock(path, async () => {
      const text = await readText()
      const root = text === undefined ? {} : parse(text)
      // Validated above, so this re-parse cannot fail; intAsBigInt keeps a foreign integer beyond 2^53 exact.
      const document = text === undefined ? new yaml.Document({}) : yaml.parseDocument(text, { intAsBigInt: true })
      const outcome = await edit(root, document)
      if (outcome.write) {
        document.setIn(['version'], DOCUMENT_VERSION)
        outcome.apply(document)
        await writeFileAtomic(path, document.toString(), { mode: 0o600, dirMode: 0o700 })
      }
      return outcome.result
    }, { waitMs: lockWaitMs })
  }

  /** Remove one section entry, taking an annotation above the first entry with it. */
  function deleteEntry(document, section, key) {
    const map = document.get(section, true)
    if (yaml.isMap(map)) {
      const first = map.items[0]
      if (first !== undefined && yaml.isScalar(first.key) && first.key.value === key) map.commentBefore = null
    }
    document.deleteIn([section, key])
  }

  return {
    async read(key) {
      assertKey(key)
      return (await readRoot()).records?.[key]
    },

    async modify(key, mutate) {
      assertKey(key)
      return write(async (root) => {
        const current = root.records?.[key]
        const next = await mutate(current)
        if (next === undefined) return { write: false, result: current }
        assertRecord(key, next)
        return { write: true, result: next, apply: (document) => document.setIn(['records', key], next) }
      })
    },

    async remove(key) {
      assertKey(key)
      return write((root) => {
        const current = root.records?.[key]
        if (current === undefined) return { write: false, result: undefined }
        return { write: true, result: current, apply: (document) => deleteEntry(document, 'records', key) }
      })
    },

    async readRef(name) {
      assertRef(name)
      const value = (await readRoot()).refs?.[name]
      return typeof value === 'string' ? value : undefined
    },

    async setRef(name, value) {
      assertRef(name)
      if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${PREFIX}: ref "${name}" needs a non-empty string value`)
      await write((root) => {
        if (root.refs?.[name] === value) return { write: false }
        return { write: true, apply: (document) => document.setIn(['refs', name], value) }
      })
    },

    async unsetRef(name) {
      assertRef(name)
      await write((root) => {
        if (root.refs?.[name] === undefined) return { write: false }
        return { write: true, apply: (document) => deleteEntry(document, 'refs', name) }
      })
    },
  }
}
