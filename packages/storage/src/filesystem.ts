import { createHash, randomUUID } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import { link, lstat, mkdir, open, readdir, realpath, rm, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { StorageError } from './errors.ts'
import { KEY_ROOTS, validateKey } from './keys.ts'
import type { GetOptions, ListEntry, PutOptions, PutResult, StatResult, Storage } from './types.ts'

const TMP_DIR = 'tmp'
const FILE_MODE = 0o600
const DIR_MODE = 0o700

export interface FilesystemStorageOptions {
  /** Test hook: runs after the temp file is durable and before it is linked into place (simulates a crash). */
  beforeFinalise?: () => void | Promise<void>
  /** Test hook: runs in `get` after the directory walk and before the file is opened (simulates a swap race). */
  beforeOpen?: (key: string) => void | Promise<void>
}

const O_READ_NOFOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW

/**
 * Private filesystem adapter. `root` holds `originals/`, `derivatives/` and `tmp/`; all three must be on one filesystem
 * (one volume), because finalising is a hard link from tmp/ into place followed by unlinking the temp name. A hard link
 * fails with EEXIST instead of replacing, so an existing key is never overwritten, and it is atomic.
 * Files are 0600, directories 0700. Leaf files are opened with O_NOFOLLOW and checked on the open descriptor; directories
 * are checked with lstat one level at a time (a residual race on directories is described in docs/storage.md).
 */
export class FilesystemStorage implements Storage {
  readonly #root: string
  readonly #opts: FilesystemStorageOptions
  #realRoot: string | undefined

  constructor(root: string, opts: FilesystemStorageOptions = {}) {
    if (!root || root.includes('\0') || !root.startsWith(sep)) throw new StorageError('invalid_key', 'storage root must be an absolute path')
    // Stryker disable next-line ConditionalExpression,EqualityOperator,MethodExpression: path.join normalises a trailing separator, so stripping it changes no path that is built
    this.#root = root.length > 1 && root.endsWith(sep) ? root.slice(0, -1) : root
    this.#opts = opts
  }

  async #base(): Promise<string> {
    // Stryker disable next-line ConditionalExpression: caching the resolved root is an optimisation: resolving it again gives the same path
    if (!this.#realRoot) {
      await mkdir(this.#root, { recursive: true, mode: DIR_MODE })
      this.#realRoot = await realpath(this.#root)
    }
    return this.#realRoot
  }

  /**
   * Walks the directories of a key one level at a time with lstat, so a symlink anywhere below the root is refused
   * (`escape_attempt`) before anything is created or opened through it. Returns null when a level does not exist and
   * `create` is false.
   */
  async #parent(key: string, create: boolean): Promise<string | null> {
    let current = await this.#base()
    for (const part of dirname(key).split('/')) {
      current = join(current, part)
      let info
      try {
        info = await lstat(current)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new StorageError('io_error')
        if (!create) return null
        try {
          await mkdir(current, { mode: DIR_MODE })
        } catch (e2) {
          if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw new StorageError('io_error')
        }
        // Stryker disable next-line ArrowFunction: a failing lstat gives undefined instead of null; both fail the next check the same way
        info = await lstat(current).catch(() => null)
      }
      if (!info || !info.isDirectory()) throw new StorageError('escape_attempt')
    }
    return current
  }

  async #path(key: string, create = false): Promise<string | null> {
    validateKey(key)
    const parent = await this.#parent(key, create)
    return parent === null ? null : join(parent, key.slice(key.lastIndexOf('/') + 1))
  }

  async put(key: string, body: Readable | Uint8Array, options: PutOptions): Promise<PutResult> {
    validateKey(key)
    if (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0) throw new StorageError('too_large', 'maxBytes must be a positive integer')
    const base = await this.#base()
    const tmpDir = join(base, TMP_DIR)
    await mkdir(tmpDir, { recursive: true, mode: DIR_MODE })
    const tmpPath = join(tmpDir, `${randomUUID()}.part`)
    const hash = createHash('sha256')
    let bytes = 0
    let finalised = false
    const handle = await open(tmpPath, 'wx', FILE_MODE)
    try {
      const source: AsyncIterable<Uint8Array> = body instanceof Uint8Array ? Readable.from([body], { objectMode: false }) : body
      for await (const chunk of source) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array)
        bytes += buf.byteLength
        if (bytes > options.maxBytes) throw new StorageError('too_large')
        hash.update(buf)
        await handle.write(buf)
      }
      if (bytes === 0) throw new StorageError('too_large', 'empty body')
      const sha256 = hash.digest('hex')
      if (options.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256) throw new StorageError('checksum_mismatch')
      await handle.sync()
      await handle.close()
      await this.#opts.beforeFinalise?.()
      const parent = await this.#parent(key, true)
      if (parent === null) throw new StorageError('io_error')
      const finalPath = join(parent, key.slice(key.lastIndexOf('/') + 1))
      try {
        await link(tmpPath, finalPath)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new StorageError('already_exists')
        throw new StorageError('io_error')
      }
      finalised = true
      await unlink(tmpPath)
      await syncDir(parent)
      return { key, sha256, bytes }
    } catch (e) {
      await handle.close().catch(() => {})
      // Stryker disable next-line ConditionalExpression,ObjectLiteral,BooleanLiteral: best-effort removal of an already unlinked temp file (force: true only silences ENOENT, which the catch below swallows too)
      if (!finalised) await rm(tmpPath, { force: true }).catch(() => {})
      if (e instanceof StorageError) throw e
      throw new StorageError('io_error')
    }
  }

  async get(key: string, options: GetOptions = {}): Promise<{ stream: Readable; bytes: number }> {
    const handle = await this.#openFile(key)
    try {
      const info = await handle.stat()
      if (options.verifySha256 !== undefined) {
        const hash = createHash('sha256')
        const buf = Buffer.allocUnsafe(64 * 1024)
        for (let pos = 0; ; ) {
          const { bytesRead } = await handle.read(buf, 0, buf.length, pos)
          if (bytesRead === 0) break
          hash.update(buf.subarray(0, bytesRead))
          pos += bytesRead
        }
        if (hash.digest('hex') !== options.verifySha256.toLowerCase()) throw new StorageError('checksum_mismatch')
      }
      // Streams from the already opened descriptor: the path is never resolved again.
      const { start, end } = options.range ?? { start: 0, end: undefined }
      if (options.range && !(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end! >= start && end! < info.size)) throw new StorageError('io_error', 'range outside the file')
      return { stream: handle.createReadStream({ start, ...(end !== undefined ? { end } : {}) }), bytes: info.size }
    } catch (e) {
      await handle.close().catch(() => {})
      if (e instanceof StorageError) throw e
      throw new StorageError('io_error')
    }
  }

  async stat(key: string): Promise<StatResult | null> {
    const path = await this.#path(key)
    if (path === null) return null
    try {
      const info = await lstat(path)
      if (!info.isFile()) return null
      return { bytes: info.size, mtimeMs: info.mtimeMs }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new StorageError('io_error')
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null
  }

  async delete(key: string): Promise<boolean> {
    const path = await this.#path(key)
    if (path === null) return false
    try {
      const info = await lstat(path)
      if (!info.isFile()) return false
      await unlink(path)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new StorageError('io_error')
    }
  }

  async list(): Promise<ListEntry[]> {
    const base = await this.#base()
    const out: ListEntry[] = []
    const walk = async (rel: string) => {
      let entries: Dirent[]
      try {
        entries = await readdir(join(base, rel), { withFileTypes: true })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
        throw new StorageError('io_error')
      }
      for (const entry of entries) {
        const next = `${rel}/${entry.name}`
        if (entry.isDirectory()) await walk(next)
        else if (entry.isFile()) {
          // symlinks and other types are never listed; a file that vanished since readdir is skipped
          // Stryker disable next-line ArrowFunction: a failing lstat gives undefined instead of null; both are skipped by the next line
          const info = await lstat(join(base, next)).catch(() => null)
          if (info?.isFile()) out.push({ key: next, bytes: info.size, mtimeMs: info.mtimeMs })
        }
      }
    }
    for (const root of KEY_ROOTS) await walk(root)
    return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
  }

  /**
   * Removes temp files older than `maxAgeMs` (a crash between write and finalise leaves only these). Returns how many
   * were removed. Files younger than the limit may belong to a write in progress and are kept.
   */
  async sweepTmp(maxAgeMs: number, now: number = Date.now()): Promise<number> {
    const dir = join(await this.#base(), TMP_DIR)
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw new StorageError('io_error')
    }
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.part')) continue
      const path = join(dir, name)
      try {
        const info = await lstat(path)
        if (info.isFile() && now - info.mtimeMs >= maxAgeMs) {
          await unlink(path)
          removed++
        }
      } catch {
        // vanished or not removable: try again on the next sweep
      }
    }
    return removed
  }

  /** Opens a stored file without following a symlink at the leaf, then proves on the descriptor that it is a regular file. */
  async #openFile(key: string): Promise<FileHandle> {
    const path = await this.#path(key)
    if (path === null) throw new StorageError('not_found')
    await this.#opts.beforeOpen?.(key)
    let handle: FileHandle
    try {
      handle = await open(path, O_READ_NOFOLLOW)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      // ELOOP: the leaf is a symlink. Answered like a missing file (nothing about the target is revealed).
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') throw new StorageError('not_found')
      throw new StorageError('io_error')
    }
    try {
      if (!(await handle.stat()).isFile()) throw new StorageError('not_found')
    } catch (e) {
      await handle.close().catch(() => {})
      throw e instanceof StorageError ? e : new StorageError('io_error')
    }
    return handle
  }
}

// Stryker disable BlockStatement: directory fsync is best effort (the catch swallows every failure), so an empty body is indistinguishable
async function syncDir(dir: string): Promise<void> {
  try {
    const h = await open(dir, 'r')
    try { await h.sync() } finally { await h.close() }
  } catch {
    // directory fsync is best effort (not supported everywhere)
  }
}
// Stryker restore BlockStatement

/**
 * Startup self-test: proves that hard links work under `root` (finalising depends on them). Named Docker volumes and local
 * disks support them; some bind mounts and network filesystems (NFS, SMB, some Docker Desktop file sharing) do not.
 * Throws `io_error` with a message that names no path.
 */
export async function assertHardLinkSupport(root: string): Promise<void> {
  if (!root || root.includes('\0') || !root.startsWith(sep)) throw new StorageError('invalid_key', 'storage root must be an absolute path')
  const dir = join(root, TMP_DIR)
  const a = join(dir, `${randomUUID()}.part`)
  const b = join(dir, `${randomUUID()}.part`)
  try {
    await mkdir(dir, { recursive: true, mode: DIR_MODE })
    const h = await open(a, 'wx', FILE_MODE)
    await h.close()
    await link(a, b)
    if ((await lstat(b)).nlink < 2) throw new Error('no link')
  } catch {
    throw new StorageError('io_error', 'storage root does not support hard links')
  } finally {
    // Stryker disable next-line ObjectLiteral,BooleanLiteral: best-effort cleanup in a finally block: the error is swallowed either way
    await rm(a, { force: true }).catch(() => {})
    // Stryker disable next-line ObjectLiteral,BooleanLiteral: best-effort cleanup in a finally block: the error is swallowed either way
    await rm(b, { force: true }).catch(() => {})
  }
}
