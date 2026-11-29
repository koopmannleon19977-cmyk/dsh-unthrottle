/**
 * Load the declarative provider registry from `providers.d/*.yml`.
 *
 * A broken descriptor never hides the healthy ones: the loader returns every
 * valid descriptor plus one error per rejected file, so `providers.mjs list`
 * can show the registry and the defects in the same run.
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DescriptorError, validateDescriptor } from './descriptor.js'
import { YamlError, parseYaml } from './yaml.js'

/** The registry that ships with this plugin. */
export const DEFAULT_DESCRIPTOR_DIR = fileURLToPath(new URL('../../providers.d/', import.meta.url))

const DESCRIPTOR_FILE = /\.ya?ml$/i

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {string} file
 * @param {unknown} error
 */
function describeError(file, error) {
  if (error instanceof YamlError) return error.message
  if (error instanceof DescriptorError) return error.message
  const message = error instanceof Error ? error.message : String(error)
  return `${file}: ${message}`
}

/**
 * Read and validate every descriptor in one directory.
 *
 * @param {string} dir
 * @param {{ optional?: boolean }} options
 */
async function loadDirectory(dir, options) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    const reason = error && typeof error === 'object' && 'code' in error ? error.code : String(error)
    if (options.optional && reason === 'ENOENT') return { descriptors: [], errors: [] }
    throw new Error(`cannot read the descriptor directory ${dir} (${reason})`)
  }
  const files = entries
    .filter(entry => entry.isFile() && DESCRIPTOR_FILE.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))

  /** @type {Array<{ descriptor: any, file: string }>} */
  const descriptors = []
  /** @type {Array<{ file: string, message: string }>} */
  const errors = []
  const seen = new Map()

  for (const file of files) {
    const fullPath = join(dir, file)
    try {
      const text = await readFile(fullPath, 'utf8')
      const document = parseYaml(text, { source: file })
      if (!isPlainObject(document)) throw new DescriptorError(file, ['the document must be a mapping'])
      const descriptor = validateDescriptor(document, { source: file })
      const expected = file.replace(DESCRIPTOR_FILE, '')
      if (descriptor.id !== expected) {
        throw new DescriptorError(file, [`id "${descriptor.id}" does not match the file name "${file}"`])
      }
      const previous = seen.get(descriptor.id)
      if (previous) {
        throw new DescriptorError(file, [`duplicate provider id "${descriptor.id}" (already defined in ${previous})`])
      }
      seen.set(descriptor.id, file)
      descriptors.push({ descriptor, file: fullPath })
    } catch (error) {
      errors.push({ file: fullPath, message: describeError(file, error) })
    }
  }
  return { descriptors, errors }
}

/**
 * Load the bundled registry and, on top of it, optional user directories. A
 * user descriptor replaces the bundled one with the same id, which is how a
 * user adds a custom endpoint or adjusts a header without editing the
 * package. Missing user directories are not an error.
 *
 * @param {{ dir?: string, overrides?: readonly string[] }} [options]
 * @returns {Promise<{
 *   dir: string,
 *   dirs: string[],
 *   descriptors: any[],
 *   byId: Map<string, any>,
 *   origins: Map<string, string>,
 *   errors: Array<{ file: string, message: string }>
 * }>}
 */
export async function loadRegistry(options = {}) {
  const dir = options.dir || DEFAULT_DESCRIPTOR_DIR
  const overrides = [...new Set((options.overrides || []).filter(entry => typeof entry === 'string' && entry.trim()))]
  /** @type {Map<string, any>} */
  const byId = new Map()
  /** @type {Map<string, string>} */
  const origins = new Map()
  /** @type {Array<{ file: string, message: string }>} */
  const errors = []

  const bundled = await loadDirectory(dir, { optional: false })
  errors.push(...bundled.errors)
  for (const { descriptor, file } of bundled.descriptors) {
    byId.set(descriptor.id, descriptor)
    origins.set(descriptor.id, file)
  }
  for (const overrideDir of overrides) {
    if (overrideDir === dir) continue
    const loaded = await loadDirectory(overrideDir, { optional: true })
    errors.push(...loaded.errors)
    for (const { descriptor, file } of loaded.descriptors) {
      byId.set(descriptor.id, descriptor)
      origins.set(descriptor.id, file)
    }
  }

  const descriptors = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  return {
    dir,
    dirs: [dir, ...overrides.filter(entry => entry !== dir)],
    descriptors,
    byId: new Map(descriptors.map(descriptor => [descriptor.id, descriptor])),
    origins,
    errors
  }
}
