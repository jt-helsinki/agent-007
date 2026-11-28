import { assertHardLinkSupport, FilesystemStorage, type Storage } from '@marketplace/storage'
import { storageRoot } from '../config'

let instance: Promise<Storage> | undefined

/**
 * The process-wide private storage (docs/storage.md): created on first use from STORAGE_ROOT, after the hard-link self-test the
 * write path depends on. A failure is not cached, so fixing the volume does not need a restart.
 */
export function getStorage(): Promise<Storage> {
  instance ??= (async () => {
    const root = storageRoot()
    await assertHardLinkSupport(root)
    return new FilesystemStorage(root)
  })().catch((error) => {
    instance = undefined
    throw error
  })
  return instance
}
