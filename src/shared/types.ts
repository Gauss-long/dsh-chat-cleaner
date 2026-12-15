/**
 * Shared request/response contracts between the Host HTTP API
 * (`/conversation-cleaner/api/*`) and the DSH Web client overlay.
 */

export type DeletionMode = 'trash' | 'permanent'

export type AttachmentSource = 'user' | 'agent'

export interface AttachmentCandidate {
  /** Content-addressed identifier, e.g. `sha256:<hex>`. */
  readonly id: string
  readonly kind: 'image' | 'file'
  readonly source: AttachmentSource
  readonly name: string
  /** Primary canonical file path on disk (inside `~/.dsh/attachments/v1`). */
  readonly path: string
  /** Related cache/object paths that belong to the same attachment digest. */
  readonly extraPaths: readonly string[]
  readonly sizeBytes: number
  readonly sharedByOtherSessions: boolean
  readonly sharedCount: number
  readonly sharedSessionTitles?: readonly string[]
}

export interface ArtifactCandidate {
  readonly path: string
  /** Relative path to session CWD when inside workspace, otherwise full path. */
  readonly relativePath: string
  readonly kind: 'file' | 'directory'
  readonly sizeBytes: number
  readonly sourceTool: string
}

export interface WorkspaceCandidate {
  readonly path: string
  readonly exists: boolean
  readonly isDefaultWorkspace: boolean
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  readonly otherSessionCount: number
  readonly otherSessionSampleTitles?: readonly string[]
  readonly approxSizeBytes?: number
  readonly truncatedSize?: boolean
}

export interface SessionActivitySummary {
  readonly active: boolean
  readonly kinds: readonly string[]
}

export interface InspectSessionResponse {
  readonly sessionId: string
  readonly title: string
  readonly createdAt: number
  readonly cwd?: string
  readonly sessionDir: string
  readonly sessionSizeBytes: number
  readonly subagentSessionIds: readonly string[]
  readonly subagentSessionDirs: readonly string[]
  readonly projCachePaths: readonly string[]
  readonly projCacheSizeBytes: number
  readonly activity: SessionActivitySummary
  readonly attachments: readonly AttachmentCandidate[]
  readonly artifacts: readonly ArtifactCandidate[]
  readonly workspace?: WorkspaceCandidate
}

export interface DeleteSessionRequest {
  readonly sessionId: string
  readonly mode: DeletionMode
  readonly attachmentIds: readonly string[]
  readonly artifactPaths: readonly string[]
  readonly deleteWorkspace: boolean
  readonly allowSharedAttachments?: boolean
  readonly forceStopActive?: boolean
}

export interface DeletedItemRecord {
  readonly path: string
  readonly category: 'session' | 'projcache' | 'attachment' | 'artifact' | 'workspace'
  readonly sizeBytes: number
}

export interface FailedItemRecord {
  readonly path: string
  readonly category: 'session' | 'projcache' | 'attachment' | 'artifact' | 'workspace'
  readonly error: string
}

export interface DeleteSessionResponse {
  readonly sessionId: string
  readonly title: string
  readonly mode: DeletionMode
  readonly deleted: readonly DeletedItemRecord[]
  readonly failed: readonly FailedItemRecord[]
  readonly freedBytes: number
  readonly workspaceRemoved: boolean
}

export interface ApiErrorBody {
  readonly code: string
  readonly message: string
  readonly details?: unknown
}
