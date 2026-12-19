import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { DshPaths } from './dsh-paths.ts'

export interface PrunedSessionsStore {
  readonly sessionIds: readonly string[]
}

/**
 * Load the list of deleted session IDs awaiting `archivedSessionIds` pruning
 * on a fresh process start (after `WorkspaceRegistry`'s in-memory header index
 * has been rebuilt without them).
 */
export async function readPrunedSessionIds(paths: DshPaths): Promise<string[]> {
  try {
    const raw = await readFile(paths.prunedSessionsFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PrunedSessionsStore>
    if (Array.isArray(parsed.sessionIds)) {
      return parsed.sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    }
  } catch {
    // Missing or invalid file starts fresh.
  }
  return []
}

export async function recordPrunedSessionIds(paths: DshPaths, sessionIds: readonly string[]): Promise<void> {
  const uniqueIncoming: string[] = []
  for (const id of sessionIds) {
    if (id.length > 0 && !uniqueIncoming.includes(id)) {
      uniqueIncoming.push(id)
    }
  }
  if (uniqueIncoming.length === 0) return

  const existing = await readPrunedSessionIds(paths)
  const existingSet = new Set(existing)
  const added = uniqueIncoming.filter(id => !existingSet.has(id))
  if (added.length === 0) return

  const next: PrunedSessionsStore = { sessionIds: [...existing, ...added] }
  await mkdir(dirname(paths.prunedSessionsFile), { recursive: true })
  await writeFile(paths.prunedSessionsFile, JSON.stringify(next, null, 2), 'utf8')
}

export async function recordPrunedSessionId(paths: DshPaths, sessionId: string): Promise<void> {
  await recordPrunedSessionIds(paths, [sessionId])
}

export async function writePrunedSessionIds(paths: DshPaths, sessionIds: readonly string[]): Promise<void> {
  await mkdir(dirname(paths.prunedSessionsFile), { recursive: true })
  await writeFile(paths.prunedSessionsFile, JSON.stringify({ sessionIds }, null, 2), 'utf8')
}

export interface PrunerHostDeps {
  readonly sessionPersistence: {
    stat(id: string): Promise<unknown>
  }
  readonly workspaceRegistry: {
    readonly archivedSessionIds: readonly string[]
    unarchiveSession(id: string): Promise<void>
  }
  readonly logger?: {
    warn(message: string, ...args: unknown[]): void
  }
}

/**
 * Prune stale `archivedSessionIds` entries left by previously deleted sessions
 * once they no longer exist in `sessionPersistence`.
 */
export async function pruneOrphanArchivedSessions(
  deps: PrunerHostDeps,
  paths: DshPaths,
): Promise<number> {
  const recorded = await readPrunedSessionIds(paths)
  if (recorded.length === 0) return 0

  const archivedSet = new Set(deps.workspaceRegistry.archivedSessionIds.map(String))
  const remaining: string[] = []
  let prunedCount = 0

  for (const sessionId of recorded) {
    let stillPersisted = false
    try {
      stillPersisted = (await deps.sessionPersistence.stat(sessionId)) !== undefined
    } catch {
      // Keep entry to retry later if storage is transiently unavailable.
      remaining.push(sessionId)
      continue
    }

    if (stillPersisted) {
      remaining.push(sessionId)
      continue
    }

    if (archivedSet.has(sessionId)) {
      try {
        await deps.workspaceRegistry.unarchiveSession(sessionId)
        prunedCount += 1
      } catch (error) {
        deps.logger?.warn('dsh-chat-cleaner: failed to prune archived session %s: %s', sessionId, error)
        remaining.push(sessionId)
      }
    }
  }

  if (remaining.length !== recorded.length) {
    await writePrunedSessionIds(paths, remaining)
  }

  return prunedCount
}
