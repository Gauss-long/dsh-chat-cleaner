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
import { recordPrunedSessionIds } from './pruner.ts'
import { pruneEmptyParents, removePaths } from './trash.ts'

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

interface PlannedRemoval {
  readonly path: string
  readonly category: DeletedItemRecord['category']
  readonly sizeBytes: number
  readonly sessionIdToPrune?: string
  readonly attachmentGroupKey?: string
  readonly isWorkspace?: boolean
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
    const inspection = await this.inspector.inspectForDelete(request.sessionId, {
      signal,
      skipWorkspaceSize: !request.deleteWorkspace,
    })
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
      this.deps.logger?.warn('dsh-chat-cleaner: flush before delete warning: %s', error)
    }

    // 3. Collect all authorized targets into a single ordered removal plan.
    const plan: PlannedRemoval[] = []

    plan.push({
      path: inspection.sessionDir,
      category: 'session',
      sizeBytes: inspection.sessionSizeBytes,
      sessionIdToPrune: request.sessionId,
    })

    for (const subDir of inspection.subagentSessionDirs) {
      plan.push({
        path: subDir,
        category: 'session',
        sizeBytes: 0,
      })
    }

    for (const cachePath of inspection.projCachePaths) {
      plan.push({
        path: cachePath,
        category: 'projcache',
        sizeBytes: 0,
      })
    }

    // Authorized attachments only (never trust arbitrary client paths).
    const requestedAttachmentIds = new Set(request.attachmentIds)
    for (const candidate of inspection.attachments) {
      if (!requestedAttachmentIds.has(candidate.id)) continue
      if (candidate.sharedByOtherSessions && request.allowSharedAttachments !== true) continue

      const allPaths = [candidate.path, ...candidate.extraPaths]
      for (const attPath of allPaths) {
        plan.push({
          path: attPath,
          category: 'attachment',
          sizeBytes: candidate.sizeBytes,
          attachmentGroupKey: candidate.id,
        })
      }
    }

    // Authorized generated artifacts only.
    const requestedArtifacts = new Set(request.artifactPaths.map(p => comparablePath(p)))
    for (const artifact of inspection.artifacts) {
      if (!requestedArtifacts.has(comparablePath(artifact.path))) continue
      plan.push({
        path: artifact.path,
        category: 'artifact',
        sizeBytes: artifact.sizeBytes,
      })
    }

    // Optional workspace/CWD directory deletion (explicit opt-in).
    if (request.deleteWorkspace && inspection.workspace?.exists) {
      const ws = inspection.workspace
      plan.push({
        path: ws.path,
        category: 'workspace',
        sizeBytes: ws.approxSizeBytes ?? 0,
        isWorkspace: true,
      })
    }

    const deleted: DeletedItemRecord[] = []
    const failed: FailedItemRecord[] = []
    const allowed: PlannedRemoval[] = []

    for (const item of plan) {
      if (isProtectedSystemPath(item.path, this.dshPaths)) {
        failed.push({
          path: item.path,
          category: item.category,
          error: 'Refused to remove protected system path',
        })
      } else {
        allowed.push(item)
      }
    }

    // 4. Execute one batched filesystem / Recycle Bin removal call.
    const batchResults = await removePaths(allowed.map(item => item.path), request.mode)

    let sessionRemoved = false
    let workspaceRemoved = false
    const attachmentRecorded = new Set<string>()
    const attachmentParentDirs = new Set<string>()

    for (let i = 0; i < allowed.length; i += 1) {
      const item = allowed[i]!
      const res = batchResults[i]
      if (res?.ok) {
        let sizeBytes = item.sizeBytes
        if (item.attachmentGroupKey !== undefined) {
          if (attachmentRecorded.has(item.attachmentGroupKey)) {
            sizeBytes = 0
          } else {
            attachmentRecorded.add(item.attachmentGroupKey)
          }
          attachmentParentDirs.add(dirname(item.path))
        }
        deleted.push({ path: item.path, category: item.category, sizeBytes })
        if (item.sessionIdToPrune === request.sessionId) {
          sessionRemoved = true
        }
        if (item.isWorkspace) {
          workspaceRemoved = true
        }
      } else {
        failed.push({
          path: item.path,
          category: item.category,
          error: res?.error ?? 'Failed to remove path',
        })
      }
    }

    if (inspection.projCacheSizeBytes > 0) {
      // Attribute cache bytes cleanly on the first deleted projcache record if present.
      const firstCacheIdx = deleted.findIndex(item => item.category === 'projcache')
      if (firstCacheIdx !== -1) {
        deleted[firstCacheIdx] = {
          ...deleted[firstCacheIdx]!,
          sizeBytes: inspection.projCacheSizeBytes,
        }
      }
    }

    // 5. Batch record pruned session IDs in a single file write.
    const idsToPrune: string[] = []
    if (sessionRemoved) {
      idsToPrune.push(request.sessionId)
    }
    idsToPrune.push(...inspection.subagentSessionIds)
    await recordPrunedSessionIds(this.dshPaths, idsToPrune)

    // 6. Prune empty attachment parent directories concurrently.
    if (attachmentParentDirs.size > 0) {
      await Promise.all(
        [...attachmentParentDirs].map(parentDir =>
          pruneEmptyParents(parentDir, this.dshPaths.attachmentsRoot),
        ),
      )
    }

    // 7. Remove empty workspace registry record when requested and unshared.
    if (workspaceRemoved && inspection.workspace?.workspaceId && inspection.workspace.otherSessionCount === 0) {
      try {
        await this.deps.workspaceRegistry.delete(inspection.workspace.workspaceId)
      } catch (error) {
        this.deps.logger?.warn(
          'dsh-chat-cleaner: failed to remove workspace entry %s: %s',
          inspection.workspace.workspaceId,
          error,
        )
      }
    }

    // 8. Invalidate inspection and scan caches so subsequent checks reflect reality.
    this.inspector.invalidate([request.sessionId, ...inspection.subagentSessionIds])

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
