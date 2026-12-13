import { assertHardLinkSupport, FilesystemStorage, type Storage } from '@marketplace/storage'
import { createS3Storage, readS3Config, storageDriverIsS3 } from '@marketplace/storage/s3'
import { storageRoot } from '../config'

let instance: Promise<Storage> | undefined

/**
 * The process-wide private storage (docs/storage.md): created on first use from STORAGE_ROOT (or the S3_* variables when STORAGE_DRIVER=s3), after the hard-link self-test the
 * write path depends on. A failure is not cached, so fixing the volume does not need a restart.
 */
export function getStorage(): Promise<Storage> {
  instance ??= (async () => {
    // STORAGE_DRIVER=s3 (decision #145): an S3-compatible bucket, no volume and no hard-link test.
    if (storageDriverIsS3(process.env)) return createS3Storage(readS3Config(process.env))
    const root = storageRoot()
    await assertHardLinkSupport(root)
    return new FilesystemStorage(root)
  })().catch((error) => {
    instance = undefined
    throw error
  })
  return instance
}
