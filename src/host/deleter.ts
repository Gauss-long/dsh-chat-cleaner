import { dirname } from 'node:path'
import type {
  DeletedItemRecord,
  DeleteSessionRequest,
  DeleteSessionResponse,
  FailedItemRecord,
} from '../shared/types.ts'
import type { DshPaths } from './dsh-paths.ts'
import type { SessionInspector } from './inspector.ts'
import { comparablePath, isProtectedSystemPath } from './path-safety.ts'
import { recordPrunedSessionId } from './pruner.ts'
import { pruneEmptyParents, removePath } from './trash.ts'

export class SessionNotFoundError extends Error {
  readonly code = 'session-not-found'
  constructor(sessionId: string) {
    super(`Session "${sessionId}" was not found.`)
  }
}

export class SessionActiveConflictError extends Error {
  readonly code = 'session-active'
  constructor(
    sessionId: string,
    readonly kinds: readonly string[],
  ) {
    super(`Session "${sessionId}" has active work (${kinds.join(', ')}).`)
  }
}

export interface DeleterDeps {
  readonly sessionPersistence: {
    flush(): Promise<void>
  }
  readonly workspaceRegistry: {
    archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
    delete(workspaceId: string): Promise<boolean>
  }
  readonly logger?: {
    warn(message: string, ...args: unknown[]): void
  }
}

export class SessionDeleter {
  constructor(
    private readonly inspector: SessionInspector,
    private readonly deps: DeleterDeps,
    private readonly dshPaths: DshPaths,
  ) {}

  async deleteSession(
    request: DeleteSessionRequest,
    signal?: AbortSignal,
  ): Promise<DeleteSessionResponse> {
    const inspection = await this.inspector.inspect(request.sessionId, signal)
    if (!inspection) {
      throw new SessionNotFoundError(request.sessionId)
    }

    if (inspection.activity.active && request.forceStopActive !== true) {
      throw new SessionActiveConflictError(request.sessionId, inspection.activity.kinds)
    }

    // 1. Archive first (idempotent) to stop active turns/jobs/subagents and
    // hide the row immediately in the sidebar via WorkspaceController feed.
    try {
      await this.deps.workspaceRegistry.archiveSession(request.sessionId, {
        stopActivity: request.forceStopActive === true || inspection.activity.active,
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (name !== 'WorkspaceUnknownSessionError') {
        throw error
      }
    }

    // 2. Flush pending writes before touching physical files on disk.
    try {
      await this.deps.sessionPersistence.flush()
    } catch (error) {
      this.deps.logger?.warn('dsh-conversation-cleaner: flush before delete warning: %s', error)
    }

    const deleted: DeletedItemRecord[] = []
    const failed: FailedItemRecord[] = []

    const tryRemove = async (
      targetPath: string,
      category: DeletedItemRecord['category'],
      sizeBytes: number,
    ): Promise<boolean> => {
      if (isProtectedSystemPath(targetPath, this.dshPaths)) {
        failed.push({ path: targetPath, category, error: 'Refused to remove protected system path' })
        return false
      }
      try {
        await removePath(targetPath, request.mode)
        deleted.push({ path: targetPath, category, sizeBytes })
        return true
      } catch (error) {
        failed.push({
          path: targetPath,
          category,
          error: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    }

    // 3. Always delete session physical directory, descendant subagent dirs, & projection cache.
    const sessionRemoved = await tryRemove(inspection.sessionDir, 'session', inspection.sessionSizeBytes)
    if (sessionRemoved) {
      await recordPrunedSessionId(this.dshPaths, request.sessionId)
    }

    for (const subDir of inspection.subagentSessionDirs) {
      await tryRemove(subDir, 'session', 0)
    }
    for (const subId of inspection.subagentSessionIds) {
      await recordPrunedSessionId(this.dshPaths, subId)
    }

    for (const cachePath of inspection.projCachePaths) {
      await tryRemove(cachePath, 'projcache', 0)
    }
    if (inspection.projCacheSizeBytes > 0) {
      // Attribute cache bytes cleanly on the first deleted projcache record if present.
      const firstCache = deleted.find(item => item.category === 'projcache')
      if (firstCache) {
        const idx = deleted.indexOf(firstCache)
        deleted[idx] = { ...firstCache, sizeBytes: inspection.projCacheSizeBytes }
      }
    }

    // 4. Delete authorized attachments only (never trust arbitrary client paths).
    const requestedAttachmentIds = new Set(request.attachmentIds)
    for (const candidate of inspection.attachments) {
      if (!requestedAttachmentIds.has(candidate.id)) continue
      if (candidate.sharedByOtherSessions && request.allowSharedAttachments !== true) continue

      const allPaths = [candidate.path, ...candidate.extraPaths]
      let recordedBytes = false
      for (const attPath of allPaths) {
        const ok = await tryRemove(attPath, 'attachment', recordedBytes ? 0 : candidate.sizeBytes)
        if (ok) {
          recordedBytes = true
          await pruneEmptyParents(dirname(attPath), this.dshPaths.attachmentsRoot)
        }
      }
    }

    // 5. Delete authorized generated artifacts only.
    const requestedArtifacts = new Set(request.artifactPaths.map(p => comparablePath(p)))
    for (const artifact of inspection.artifacts) {
      if (!requestedArtifacts.has(comparablePath(artifact.path))) continue
      await tryRemove(artifact.path, 'artifact', artifact.sizeBytes)
    }

    // 6. Optional workspace/CWD directory deletion (explicit opt-in).
    let workspaceRemoved = false
    if (request.deleteWorkspace && inspection.workspace?.exists) {
      const ws = inspection.workspace
      workspaceRemoved = await tryRemove(ws.path, 'workspace', ws.approxSizeBytes ?? 0)
      if (workspaceRemoved && ws.workspaceId && ws.otherSessionCount === 0) {
        try {
          await this.deps.workspaceRegistry.delete(ws.workspaceId)
        } catch (error) {
          this.deps.logger?.warn('dsh-conversation-cleaner: failed to remove workspace entry %s: %s', ws.workspaceId, error)
        }
      }
    }

    const freedBytes = deleted.reduce((sum, item) => sum + item.sizeBytes, 0)
    return {
      sessionId: request.sessionId,
      title: inspection.title,
      mode: request.mode,
      deleted,
      failed,
      freedBytes,
      workspaceRemoved,
    }
  }
}
