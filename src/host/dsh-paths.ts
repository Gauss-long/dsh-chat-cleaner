import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Resolved local DeepSeek Harness filesystem layout. */
export interface DshPaths {
  readonly dshHome: string
  readonly sessionsDir: string
  readonly storagesDir: string
  readonly projCacheSessionsDir: string
  readonly attachmentsRoot: string
  readonly attachmentImagesDir: string
  readonly attachmentFilesDir: string
  readonly attachmentFileObjectsDir: string
  readonly attachmentCacheDir: string
  readonly cleanerStateDir: string
  readonly prunedSessionsFile: string
  readonly scanCacheFile: string
}

/**
 * Resolve DSH home and storage directories, honoring `DSH_HOME` when set.
 */
export function resolveDshPaths(customDshHome?: string): DshPaths {
  const rawHome = customDshHome ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  const dshHome = resolve(rawHome)
  const attachmentsRoot = join(dshHome, 'attachments', 'v1')
  const storagesDir = join(dshHome, 'storages')
  const cleanerStateDir = join(dshHome, 'chat-cleaner')
  return {
    dshHome,
    sessionsDir: join(dshHome, 'sessions'),
    storagesDir,
    projCacheSessionsDir: join(storagesDir, 'session_projcache', 'sessions'),
    attachmentsRoot,
    attachmentImagesDir: join(attachmentsRoot, 'objects'),
    attachmentFilesDir: join(attachmentsRoot, 'files'),
    attachmentFileObjectsDir: join(attachmentsRoot, 'file-objects'),
    attachmentCacheDir: join(dshHome, 'cache', 'attachments'),
    cleanerStateDir,
    prunedSessionsFile: join(cleanerStateDir, 'pruned-sessions.json'),
    scanCacheFile: join(cleanerStateDir, 'scan-cache.json'),
  }
}
