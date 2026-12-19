import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ApiErrorBody, DeleteSessionRequest, DeletionMode, InspectSessionResponse } from './shared/types.ts'
import { resolveDshPaths } from './host/dsh-paths.ts'
import { SessionActiveConflictError, SessionDeleter, SessionNotFoundError } from './host/deleter.ts'
import { SessionInspector, type MinimalSessionActivity } from './host/inspector.ts'
import { openAuthorizedPath } from './host/opener.ts'
import { comparablePath } from './host/path-safety.ts'
import { pruneOrphanArchivedSessions } from './host/pruner.ts'
import { disposeTrashWorker, warmTrashWorker } from './host/trash.ts'

export const name = 'dsh-chat-cleaner'

export const inject = [
  'webServer',
  'sessions',
  'connection',
  'sessionPersistence',
  'workspaceRegistry',
] as const

export interface CleanerConfig {
  readonly dshHome?: string
}

export type {
  ApiErrorBody,
  ArtifactCandidate,
  AttachmentCandidate,
  DeleteSessionRequest,
  DeleteSessionResponse,
  DeletionMode,
  InspectSessionResponse,
  WorkspaceCandidate,
} from './shared/types.ts'

const MAX_JSON_BODY_BYTES = 1024 * 1024

interface ConnectionServiceLike {
  admit(req: IncomingMessage): unknown
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function writeApiError(res: ServerResponse, status: number, error: ApiErrorBody): void {
  writeJson(res, status, { ok: false, error })
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_JSON_BODY_BYTES) {
        rejectPromise(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolvePromise({})
        return
      }
      try {
        resolvePromise(JSON.parse(raw))
      } catch {
        rejectPromise(new Error('Invalid JSON request body'))
      }
    })
    req.once('error', rejectPromise)
  })
}

function parseDeleteRequest(body: unknown): DeleteSessionRequest | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const obj = body as Record<string, unknown>
  if (typeof obj['sessionId'] !== 'string' || obj['sessionId'].trim().length === 0) return undefined
  const mode: DeletionMode = obj['mode'] === 'permanent' ? 'permanent' : 'trash'
  const attachmentIds = Array.isArray(obj['attachmentIds'])
    ? obj['attachmentIds'].filter((item): item is string => typeof item === 'string')
    : []
  const artifactPaths = Array.isArray(obj['artifactPaths'])
    ? obj['artifactPaths'].filter((item): item is string => typeof item === 'string')
    : []
  const deleteWorkspace = obj['deleteWorkspace'] === true
  const allowSharedAttachments = obj['allowSharedAttachments'] === true
  const forceStopActive = obj['forceStopActive'] === true
  return {
    sessionId: obj['sessionId'].trim(),
    mode,
    attachmentIds,
    artifactPaths,
    deleteWorkspace,
    allowSharedAttachments,
    forceStopActive,
  }
}

export function apply(ctx: Context, config?: CleanerConfig): void {
  const dshPaths = resolveDshPaths(config?.dshHome)

  // Follow DSH's connection.authentication child-fiber fence contract.
  const admitted = (verdict: unknown): boolean =>
    !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
  let admit: ((req: IncomingMessage) => boolean) | undefined

  ctx.inject(['connection.authentication'], (providerCtx) => {
    const connection = (providerCtx as unknown as { connection: ConnectionServiceLike }).connection
    const call = connection.admit
    admit = (req) => admitted(call.call(connection, req))
  })

  const fence = (req: IncomingMessage): boolean => {
    if (admit !== undefined) return admit(req)
    return false
  }

  const inspector = new SessionInspector(
    {
      sessionPersistence: ctx.sessionPersistence as unknown as ConstructorParameters<typeof SessionInspector>[0]['sessionPersistence'],
      workspaceRegistry: ctx.workspaceRegistry as unknown as ConstructorParameters<typeof SessionInspector>[0]['workspaceRegistry'],
      sessions: ctx.sessions,
      checkSessionActivity: async (sessionId: string) => {
        const result = await (ctx as unknown as {
          waterfall(event: string, payload: { sessionId: string }, fallback: () => Promise<readonly MinimalSessionActivity[]>): Promise<readonly MinimalSessionActivity[]>
        }).waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
        return result
      },
    },
    dshPaths,
  )

  const deleter = new SessionDeleter(
    inspector,
    {
      sessionPersistence: ctx.sessionPersistence,
      workspaceRegistry: ctx.workspaceRegistry as unknown as ConstructorParameters<typeof SessionDeleter>[1]['workspaceRegistry'],
      logger: ctx.logger,
    },
    dshPaths,
  )

  interface AuthorizedOpenTarget {
    readonly path: string
    readonly displayName?: string
  }
  const authorizedOpenCache = new Map<string, { expiresAt: number; targets: Map<string, AuthorizedOpenTarget> }>()
  const OPEN_CACHE_TTL_MS = 15 * 60 * 1000

  const cacheAuthorizedTargets = (result: InspectSessionResponse): Map<string, AuthorizedOpenTarget> => {
    const targets = new Map<string, AuthorizedOpenTarget>()
    targets.set(comparablePath(result.sessionDir), { path: result.sessionDir })
    for (const subDir of result.subagentSessionDirs) {
      targets.set(comparablePath(subDir), { path: subDir })
    }
    for (const att of result.attachments) {
      targets.set(comparablePath(att.path), { path: att.path, displayName: att.name })
    }
    for (const art of result.artifacts) {
      targets.set(comparablePath(art.path), { path: art.path })
    }
    if (result.workspace?.exists) {
      targets.set(comparablePath(result.workspace.path), { path: result.workspace.path })
    }
    authorizedOpenCache.set(result.sessionId, {
      expiresAt: Date.now() + OPEN_CACHE_TTL_MS,
      targets,
    })
    return targets
  }

  // Low-priority background warm-up of the persistent session scan cache so the
  // first modal open after startup is snappy even for large histories.
  const warmupController = new AbortController()
  const warmupTimer = setTimeout(() => {
    void inspector.warmSessionCache(warmupController.signal).catch((error: unknown) => {
      if (warmupController.signal.aborted) return
      ctx.logger.warn('dsh-chat-cleaner: scan cache warm-up failed: %s', error)
    })
  }, 2500)
  warmupTimer.unref?.()

  ctx.effect(() => () => {
    clearTimeout(warmupTimer)
    warmupController.abort()
    disposeTrashWorker()
  }, 'dsh-chat-cleaner: dispose trash worker and scan warm-up')

  // Prune orphan archivedSessionIds left by deletions in previous app runs.
  void pruneOrphanArchivedSessions(
    {
      sessionPersistence: ctx.sessionPersistence,
      workspaceRegistry: ctx.workspaceRegistry as unknown as Parameters<typeof pruneOrphanArchivedSessions>[0]['workspaceRegistry'],
      logger: ctx.logger,
    },
    dshPaths,
  ).catch((error: unknown) => {
    ctx.logger.warn('dsh-chat-cleaner: startup orphan prune failed: %s', error)
  })

  ctx.effect(() => ctx.webServer.register({
    auth: 'anonymous',
    kind: 'prefix',
    path: '/chat-cleaner/api',
    handler: async (req, res) => {
      const nodeReq = req as unknown as IncomingMessage
      const nodeRes = res as unknown as ServerResponse

      if (!fence(nodeReq)) {
        writeApiError(nodeRes, 403, { code: 'forbidden', message: 'Forbidden' })
        return
      }
      if (nodeReq.method !== 'POST') {
        writeApiError(nodeRes, 405, { code: 'method-not-allowed', message: 'Method not allowed' })
        return
      }

      const pathname = new URL(nodeReq.url ?? '/', 'http://dsh.internal').pathname
      const method = pathname.startsWith('/chat-cleaner/api/')
        ? pathname.slice('/chat-cleaner/api/'.length)
        : ''

      const controller = new AbortController()
      const abort = (): void => { controller.abort() }
      nodeRes.once('close', abort)

      try {
        const body = await readJsonBody(nodeReq)

        if (method === 'inspect') {
          const sessionId = typeof (body as Record<string, unknown> | null)?.['sessionId'] === 'string'
            ? String((body as Record<string, unknown>)['sessionId']).trim()
            : ''
          if (!sessionId) {
            writeApiError(nodeRes, 400, { code: 'invalid-request', message: 'sessionId is required' })
            return
          }
          // Pre-warm the Windows Recycle Bin worker while the user reviews the modal.
          warmTrashWorker()
          const result = await inspector.inspect(sessionId, controller.signal)
          if (!result) {
            writeApiError(nodeRes, 404, { code: 'session-not-found', message: `Session "${sessionId}" not found` })
            return
          }
          cacheAuthorizedTargets(result)
          if (!controller.signal.aborted) {
            writeJson(nodeRes, 200, { ok: true, data: result })
          }
          return
        }

        if (method === 'open') {
          const obj = (body && typeof body === 'object' && !Array.isArray(body))
            ? (body as Record<string, unknown>)
            : {}
          const sessionId = typeof obj['sessionId'] === 'string' ? obj['sessionId'].trim() : ''
          const rawPath = typeof obj['path'] === 'string' ? obj['path'].trim() : ''
          const reveal = obj['reveal'] === true
          if (!sessionId || !rawPath) {
            writeApiError(nodeRes, 400, { code: 'invalid-request', message: 'sessionId and path are required' })
            return
          }

          let entry = authorizedOpenCache.get(sessionId)
          if (!entry || entry.expiresAt < Date.now()) {
            const inspected = await inspector.inspect(sessionId, controller.signal)
            if (!inspected) {
              writeApiError(nodeRes, 404, { code: 'session-not-found', message: `Session "${sessionId}" not found` })
              return
            }
            entry = { expiresAt: Date.now() + OPEN_CACHE_TTL_MS, targets: cacheAuthorizedTargets(inspected) }
          }

          const target = entry.targets.get(comparablePath(rawPath))
          if (!target) {
            writeApiError(nodeRes, 403, { code: 'forbidden', message: 'Path is not authorized for this session' })
            return
          }

          const openResult = await openAuthorizedPath(target.path, {
            ...(target.displayName ? { displayName: target.displayName } : {}),
            reveal,
          })
          if (!controller.signal.aborted) {
            writeJson(nodeRes, 200, { ok: true, data: openResult })
          }
          return
        }

        if (method === 'delete') {
          const parsed = parseDeleteRequest(body)
          if (!parsed) {
            writeApiError(nodeRes, 400, { code: 'invalid-request', message: 'Invalid delete request payload' })
            return
          }
          const result = await deleter.deleteSession(parsed, controller.signal)
          authorizedOpenCache.delete(parsed.sessionId)
          if (!controller.signal.aborted) {
            writeJson(nodeRes, 200, { ok: true, data: result })
          }
          return
        }

        writeApiError(nodeRes, 404, { code: 'not-found', message: `Unknown method "${method}"` })
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof SessionNotFoundError) {
          writeApiError(nodeRes, 404, { code: error.code, message: error.message })
          return
        }
        if (error instanceof SessionActiveConflictError) {
          writeApiError(nodeRes, 409, {
            code: error.code,
            message: error.message,
            details: { kinds: error.kinds },
          })
          return
        }
        writeApiError(nodeRes, 500, {
          code: 'internal-error',
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        nodeRes.off('close', abort)
      }
    },
  }), 'dsh-chat-cleaner: HTTP API routes')
}
