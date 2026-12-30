import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  ArtifactCandidate,
  AttachmentCandidate,
  AttachmentSource,
  InspectSessionResponse,
  SessionActivitySummary,
  WorkspaceCandidate,
} from '../shared/types.ts'
import type { DshPaths } from './dsh-paths.ts'
import { comparablePath, isProtectedSystemPath, isSubPathOrEqual } from './path-safety.ts'
import { computePathSize } from './trash.ts'

export interface MinimalSessionHeader {
  readonly id: string
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly origin?: string
}

export interface MinimalSessionSnapshot {
  readonly header: MinimalSessionHeader
  readonly revision: string
  readonly sizeBytes?: number
  readonly location?: { readonly kind: string; readonly path: string }
}

export interface MinimalSessionEvent {
  readonly seq?: number
  readonly type: string
  readonly data: unknown
}

export interface MinimalSessionReadHandle {
  read(offset?: number, length?: number, options?: { readonly signal?: AbortSignal }): Promise<{
    readonly events: readonly MinimalSessionEvent[]
  }>
  close(): Promise<void>
}

export interface MinimalSessionPersistence {
  stat(id: string, options?: { readonly signal?: AbortSignal }): Promise<MinimalSessionSnapshot | undefined>
  open(id: string, access: 'read' | 'write', options?: { readonly signal?: AbortSignal }): Promise<MinimalSessionReadHandle>
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly MinimalSessionSnapshot[]>
  flush(): Promise<void>
}

export interface MinimalEnvironmentResource {
  readonly kind: string
  readonly path?: string
}

export interface MinimalEnvironment {
  readonly id: string
  readonly resources?: readonly MinimalEnvironmentResource[]
}

export interface MinimalEnvironmentStore {
  mainDirectory?(id: string): string
  get?(id: string): MinimalEnvironment | undefined
}

export interface MinimalWorkspace {
  readonly id: string
  readonly path?: string
  readonly defaultEnvironmentId?: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

export interface MinimalSessionActivity {
  readonly kind: string
}

export interface InspectorDeps {
  readonly sessionPersistence: MinimalSessionPersistence
  readonly workspaceRegistry: {
    list(): readonly MinimalWorkspace[]
    readonly environments?: MinimalEnvironmentStore
    resolveBySession?(sessionId: string): MinimalWorkspace | undefined
  }
  readonly sessions?: {
    get(id: string): unknown
  }
  readonly checkSessionActivity?: (sessionId: string) => Promise<readonly MinimalSessionActivity[]>
}

const ATTACHMENT_ID_RE = /^sha256:([a-f0-9]{64})$/u

const FILE_CREATION_TOOL_RE = /(?:write|create|save|edit|replace|patch|mkdir|make_dir|append|touch|notebook)/iu

const PATH_ARG_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_path',
  'targetPath',
  'output_path',
  'outputPath',
  'targetFile',
  'TargetFile',
  'Path',
  'directory',
  'dir_path',
  'dirPath',
  'dest',
  'destination',
  'filename',
] as const

interface RawAttachmentRef {
  readonly id: string
  readonly kind: 'image' | 'file'
  readonly source: AttachmentSource
  readonly name?: string
}

interface RawArtifactRef {
  readonly rawPath: string
  readonly sourceTool: string
}

interface SessionScanCacheEntry {
  readonly revision: string
  readonly title: string
  readonly attachmentIds: ReadonlySet<string>
}

/**
 * Collect all descendant subagent sessions rooted at `targetSessionId`.
 * Safely handles sessions with zero subagents (returns `[]`) and cyclic graphs.
 */
export function collectDescendantSubagents(
  targetSessionId: string,
  allSnapshots: readonly MinimalSessionSnapshot[],
): MinimalSessionSnapshot[] {
  const childrenByParent = new Map<string, MinimalSessionSnapshot[]>()
  for (const snap of allSnapshots) {
    const parent = snap.header.parentSession
    if (snap.header.origin === 'subagent' && typeof parent === 'string' && parent.length > 0) {
      let bucket = childrenByParent.get(parent)
      if (!bucket) {
        bucket = []
        childrenByParent.set(parent, bucket)
      }
      bucket.push(snap)
    }
  }

  const descendants: MinimalSessionSnapshot[] = []
  const visited = new Set<string>([targetSessionId])
  const queue: string[] = [targetSessionId]

  while (queue.length > 0) {
    const currentId = queue.shift()!
    const children = childrenByParent.get(currentId)
    if (!children) continue
    for (const child of children) {
      if (visited.has(child.header.id)) continue
      visited.add(child.header.id)
      descendants.push(child)
      queue.push(child.header.id)
    }
  }

  return descendants
}

export interface InspectOptions {
  readonly skipWorkspaceSize?: boolean
}

interface InspectionCacheEntry {
  readonly expiresAt: number
  readonly revision: string
  readonly result: InspectSessionResponse
}

interface PersistedScanCacheEntry {
  readonly revision: string
  readonly title: string
  readonly attachmentIds: readonly string[]
}

interface PersistedScanCache {
  readonly version: 1
  readonly entries: Record<string, PersistedScanCacheEntry>
}

const INSPECTION_CACHE_TTL_MS = 60_000

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++
      results[idx] = await fn(items[idx]!, idx)
    }
  }
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

export class SessionInspector {
  private readonly sessionCache = new Map<string, SessionScanCacheEntry>()
  private readonly inspectionCache = new Map<string, InspectionCacheEntry>()
  private readonly inFlightScans = new Map<string, Promise<SessionScanCacheEntry>>()
  private scanCacheLoadPromise?: Promise<void>
  private scanCacheDirty = false
  private persistChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly deps: InspectorDeps,
    private readonly dshPaths: DshPaths,
  ) {}

  invalidate(sessionIds: readonly string[]): void {
    // Clearing all cached inspections guarantees shared attachment/workspace counts stay accurate.
    this.inspectionCache.clear()
    let removed = false
    for (const id of sessionIds) {
      if (this.sessionCache.delete(id)) {
        removed = true
      }
    }
    if (removed) {
      this.scanCacheDirty = true
      void this.persistScanCacheIfDirty()
    }
  }

  private ensureScanCacheLoaded(): Promise<void> {
    if (!this.scanCacheLoadPromise) {
      this.scanCacheLoadPromise = (async () => {
        try {
          const raw = await readFile(this.dshPaths.scanCacheFile, 'utf8')
          const parsed = JSON.parse(raw) as Partial<PersistedScanCache> | null
          if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
            return
          }
          for (const [id, entry] of Object.entries(parsed.entries)) {
            if (this.sessionCache.has(id)) continue
            if (!entry || typeof entry !== 'object') continue
            if (typeof entry.revision !== 'string' || typeof entry.title !== 'string') continue
            if (!Array.isArray(entry.attachmentIds)) continue
            const ids = new Set(entry.attachmentIds.filter((v): v is string => typeof v === 'string'))
            this.sessionCache.set(id, {
              revision: entry.revision,
              title: entry.title,
              attachmentIds: ids,
            })
          }
        } catch {
          // Missing or corrupt cache file starts fresh cleanly.
        }
      })()
    }
    return this.scanCacheLoadPromise
  }

  private cacheSessionEntry(sessionId: string, entry: SessionScanCacheEntry): void {
    const prev = this.sessionCache.get(sessionId)
    if (
      prev
      && prev.revision === entry.revision
      && prev.title === entry.title
      && prev.attachmentIds.size === entry.attachmentIds.size
    ) {
      let same = true
      for (const id of entry.attachmentIds) {
        if (!prev.attachmentIds.has(id)) {
          same = false
          break
        }
      }
      if (same) return
    }
    this.sessionCache.set(sessionId, entry)
    this.scanCacheDirty = true
  }

  private persistScanCacheIfDirty(): Promise<void> {
    if (!this.scanCacheDirty) return this.persistChain
    this.scanCacheDirty = false

    const entries: Record<string, PersistedScanCacheEntry> = {}
    for (const [id, entry] of this.sessionCache.entries()) {
      entries[id] = {
        revision: entry.revision,
        title: entry.title,
        attachmentIds: [...entry.attachmentIds],
      }
    }
    const payload = JSON.stringify({ version: 1, entries } satisfies PersistedScanCache)
    const filePath = this.dshPaths.scanCacheFile

    this.persistChain = this.persistChain
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true })
        await writeFile(filePath, payload, 'utf8')
      })
      .catch(() => {
        // Cache persistence is best-effort and must never fail inspection.
      })

    return this.persistChain
  }

  /**
   * Low-priority background warm-up of the persistent per-session scan cache.
   * Safe to abort at any time; completed entries are still flushed to disk.
   */
  async warmSessionCache(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    await this.ensureScanCacheLoaded()
    signal?.throwIfAborted()

    let allSnapshots: readonly MinimalSessionSnapshot[]
    try {
      allSnapshots = await this.deps.sessionPersistence.list({ signal })
    } catch {
      return
    }

    const activeIds = new Set(allSnapshots.map(s => s.header.id))
    for (const cachedId of this.sessionCache.keys()) {
      if (!activeIds.has(cachedId)) {
        this.sessionCache.delete(cachedId)
        this.scanCacheDirty = true
      }
    }

    const pending = allSnapshots.filter((snap) => {
      const cached = this.sessionCache.get(snap.header.id)
      return !cached || cached.revision !== snap.revision
    })

    try {
      const concurrency = 3
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (cursor < pending.length) {
          if (signal?.aborted) return
          const snap = pending[cursor++]
          if (!snap) continue
          try {
            await this.getCachedSessionScan(snap, signal)
          } catch {
            if (signal?.aborted) return
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()))
    } finally {
      await this.persistScanCacheIfDirty()
    }
  }

  async inspectForDelete(
    sessionId: string,
    options?: { readonly signal?: AbortSignal; readonly skipWorkspaceSize?: boolean },
  ): Promise<InspectSessionResponse | undefined> {
    const signal = options?.signal
    signal?.throwIfAborted()
    const snapshot = await this.deps.sessionPersistence.stat(sessionId, { signal })
    if (snapshot === undefined) {
      this.inspectionCache.delete(sessionId)
      return undefined
    }

    const cached = this.inspectionCache.get(sessionId)
    if (cached && cached.expiresAt >= Date.now() && cached.revision === snapshot.revision) {
      const activity = await this.resolveActivity(sessionId)
      return {
        ...cached.result,
        activity,
      }
    }

    return await this.inspect(sessionId, signal, { skipWorkspaceSize: options?.skipWorkspaceSize })
  }

  async inspect(
    sessionId: string,
    signal?: AbortSignal,
    options?: InspectOptions,
  ): Promise<InspectSessionResponse | undefined> {
    signal?.throwIfAborted()
    const snapshot = await this.deps.sessionPersistence.stat(sessionId, { signal })
    if (snapshot === undefined) return undefined

    const [, allSnapshots] = await Promise.all([
      this.ensureScanCacheLoaded(),
      this.deps.sessionPersistence.list({ signal }).catch(() => [snapshot]),
    ])

    const subagentSnapshots = collectDescendantSubagents(sessionId, allSnapshots)
    const subagentSessionIds = subagentSnapshots.map(s => s.header.id)
    const familyIdSet = new Set<string>([sessionId, ...subagentSessionIds])

    const [mainEvents, subagentEventLists] = await Promise.all([
      this.readAllEvents(sessionId, signal),
      Promise.all(subagentSnapshots.map(async (subSnap) => {
        try {
          return await this.readAllEvents(subSnap.header.id, signal)
        } catch {
          // Skip unreadable subagent logs cleanly without failing inspection.
          return [] as MinimalSessionEvent[]
        }
      })),
    ])
    const allEvents: MinimalSessionEvent[] = [...mainEvents, ...subagentEventLists.flat()]

    const header = snapshot.header
    const cwd = typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined

    const sessionDir = await this.resolveSessionDir(sessionId, snapshot)
    const subDirResults = await Promise.all(
      subagentSnapshots.map(subSnap => this.resolveSessionDir(subSnap.header.id, subSnap)),
    )

    const seenDirs = new Set<string>([comparablePath(sessionDir)])
    const subagentSessionDirs: string[] = []
    for (const subDir of subDirResults) {
      const cmp = comparablePath(subDir)
      if (!seenDirs.has(cmp)) {
        seenDirs.add(cmp)
        subagentSessionDirs.push(subDir)
      }
    }

    const projCachePaths = await this.findProjCachePathsForFamily(familyIdSet)

    const [mainSize, subSizes, projCacheSizes] = await Promise.all([
      sessionDir
        ? computePathSize(sessionDir, 500).then(r => r.sizeBytes)
        : Promise.resolve(snapshot.sizeBytes ?? 0),
      Promise.all(subagentSessionDirs.map(subDir => computePathSize(subDir, 500).then(r => r.sizeBytes))),
      Promise.all(projCachePaths.map(p => computePathSize(p, 10).then(r => r.sizeBytes))),
    ])

    const sessionSizeBytes = mainSize + subSizes.reduce((sum, n) => sum + n, 0)
    const projCacheSizeBytes = projCacheSizes.reduce((sum, n) => sum + n, 0)

    const title = extractTitle(mainEvents, sessionId)
    const mainRawAttachments = extractAttachments(mainEvents, false)
    const subRawAttachmentsList = subagentEventLists.map(evList => extractAttachments(evList, true))
    const rawAttachments = mergeRawAttachments(mainRawAttachments, ...subRawAttachmentsList)
    const rawArtifacts = extractArtifacts(allEvents)

    // Populate the persistent scan cache with the sessions we just parsed.
    this.cacheSessionEntry(sessionId, {
      revision: snapshot.revision,
      title,
      attachmentIds: new Set(mainRawAttachments.map(ref => ref.id)),
    })
    for (let i = 0; i < subagentSnapshots.length; i += 1) {
      const subSnap = subagentSnapshots[i]!
      const subEvents = subagentEventLists[i] ?? []
      const subRawAttachments = subRawAttachmentsList[i] ?? []
      this.cacheSessionEntry(subSnap.header.id, {
        revision: subSnap.revision,
        title: extractTitle(subEvents, subSnap.header.id),
        attachmentIds: new Set(subRawAttachments.map(ref => ref.id)),
      })
    }

    const targetAttachmentIds = new Set(rawAttachments.map(ref => ref.id))

    const [attachments, artifacts, workspace, activity] = await Promise.all([
      rawAttachments.length === 0
        ? Promise.resolve<AttachmentCandidate[]>([])
        : this.buildOtherSessionAttachmentUsage(familyIdSet, allSnapshots, targetAttachmentIds, signal)
            .then(usageMap => this.resolveAttachments(rawAttachments, usageMap)),
      this.resolveArtifacts(rawArtifacts, cwd),
      this.resolveWorkspaceCandidate(
        sessionId,
        familyIdSet,
        cwd,
        allSnapshots,
        signal,
        options?.skipWorkspaceSize === true,
      ),
      this.resolveActivity(sessionId),
    ])

    await this.persistScanCacheIfDirty()

    const result: InspectSessionResponse = {
      sessionId,
      title,
      createdAt: header.createdAt,
      ...(cwd ? { cwd } : {}),
      sessionDir,
      sessionSizeBytes,
      subagentSessionIds,
      subagentSessionDirs,
      projCachePaths,
      projCacheSizeBytes,
      activity,
      attachments,
      artifacts,
      ...(workspace ? { workspace } : {}),
    }

    if (!options?.skipWorkspaceSize) {
      this.inspectionCache.set(sessionId, {
        expiresAt: Date.now() + INSPECTION_CACHE_TTL_MS,
        revision: snapshot.revision,
        result,
      })
    }

    return result
  }

  private async readAllEvents(sessionId: string, signal?: AbortSignal): Promise<MinimalSessionEvent[]> {
    const handle = await this.deps.sessionPersistence.open(sessionId, 'read', { signal })
    const all: MinimalSessionEvent[] = []
    try {
      let offset = 0
      const pageSize = 1000
      while (true) {
        signal?.throwIfAborted()
        const result = await handle.read(offset, pageSize, { signal })
        if (result.events.length === 0) break
        all.push(...result.events)
        if (result.events.length < pageSize) break
        offset += result.events.length
      }
    } finally {
      await handle.close()
    }
    return all
  }

  private async resolveSessionDir(sessionId: string, snapshot: MinimalSessionSnapshot): Promise<string> {
    if (snapshot.location?.path) {
      return dirname(snapshot.location.path)
    }
    try {
      const buckets = await readdir(this.dshPaths.sessionsDir, { withFileTypes: true })
      for (const bucket of buckets) {
        if (!bucket.isDirectory()) continue
        const candidate = join(this.dshPaths.sessionsDir, bucket.name, sessionId)
        try {
          const st = await lstat(candidate)
          if (st.isDirectory()) return candidate
        } catch {
          // Continue searching buckets.
        }
      }
    } catch {
      // Missing sessions root.
    }
    return join(this.dshPaths.sessionsDir, sessionId)
  }

  private async findProjCachePathsForFamily(familyIdSet: ReadonlySet<string>): Promise<string[]> {
    const matches = new Set<string>()
    try {
      const entries = await readdir(this.dshPaths.projCacheSessionsDir, { withFileTypes: true })
      for (const entry of entries) {
        const name = entry.name
        if (familyIdSet.has(name)) {
          matches.add(join(this.dshPaths.projCacheSessionsDir, name))
          continue
        }
        const dotIdx = name.indexOf('.')
        if (dotIdx > 0 && familyIdSet.has(name.slice(0, dotIdx))) {
          matches.add(join(this.dshPaths.projCacheSessionsDir, name))
        }
      }
    } catch {
      // Directory may not exist yet.
    }
    return [...matches]
  }

  private async getCachedSessionScan(
    snap: MinimalSessionSnapshot,
    signal?: AbortSignal,
  ): Promise<SessionScanCacheEntry> {
    const cached = this.sessionCache.get(snap.header.id)
    if (cached && cached.revision === snap.revision) {
      return cached
    }

    const flightKey = `${snap.header.id}:${snap.revision}`
    const existingFlight = this.inFlightScans.get(flightKey)
    if (existingFlight) {
      return await existingFlight
    }

    const scanPromise = (async (): Promise<SessionScanCacheEntry> => {
      const attachmentIds = new Set<string>()
      let title = snap.header.id
      try {
        const events = await this.readAllEvents(snap.header.id, signal)
        title = extractTitle(events, snap.header.id)
        for (const ref of extractAttachments(events)) {
          attachmentIds.add(ref.id)
        }
      } catch (error) {
        if (signal?.aborted) {
          throw error
        }
        // Skip unreadable historical sessions cleanly.
      }

      const entry: SessionScanCacheEntry = {
        revision: snap.revision,
        title,
        attachmentIds,
      }
      this.cacheSessionEntry(snap.header.id, entry)
      return entry
    })()

    this.inFlightScans.set(flightKey, scanPromise)
    try {
      return await scanPromise
    } finally {
      this.inFlightScans.delete(flightKey)
    }
  }

  private async buildOtherSessionAttachmentUsage(
    familyIdSet: ReadonlySet<string>,
    allSnapshots: readonly MinimalSessionSnapshot[],
    targetAttachmentIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<Map<string, { count: number; titles: string[] }>> {
    const usage = new Map<string, { count: number; titles: string[] }>()
    if (targetAttachmentIds.size === 0) return usage

    const activeIds = new Set(allSnapshots.map(s => s.header.id))
    for (const cachedId of this.sessionCache.keys()) {
      if (!activeIds.has(cachedId)) {
        this.sessionCache.delete(cachedId)
        this.scanCacheDirty = true
      }
    }

    // Group attachments by root user conversation (subagents roll up into their
    // parent user conversation rather than inflating shared counts).
    const rootBySessionId = new Map<string, MinimalSessionSnapshot>()
    const byId = new Map(allSnapshots.map(s => [s.header.id, s]))

    const findRootSession = (snap: MinimalSessionSnapshot): MinimalSessionSnapshot => {
      let current: MinimalSessionSnapshot | undefined = snap
      const seen = new Set<string>()
      while (
        current
        && current.header.origin === 'subagent'
        && typeof current.header.parentSession === 'string'
        && !seen.has(current.header.id)
      ) {
        seen.add(current.header.id)
        const parent = byId.get(current.header.parentSession)
        if (!parent) break
        current = parent
      }
      return current ?? snap
    }

    for (const snap of allSnapshots) {
      if (familyIdSet.has(snap.header.id)) continue
      rootBySessionId.set(snap.header.id, findRootSession(snap))
    }

    const pending = allSnapshots.filter((s) => {
      if (familyIdSet.has(s.header.id)) return false
      const root = rootBySessionId.get(s.header.id)
      if (root && familyIdSet.has(root.header.id)) return false
      return true
    })

    const rootAttachmentSets = new Map<string, { title: string; ids: Set<string> }>()
    const concurrency = 6
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        signal?.throwIfAborted()
        const snap = pending[cursor++]
        if (!snap) continue
        const scan = await this.getCachedSessionScan(snap, signal)
        const matchedIds: string[] = []
        for (const id of scan.attachmentIds) {
          if (targetAttachmentIds.has(id)) {
            matchedIds.push(id)
          }
        }
        if (matchedIds.length === 0) continue

        const root = rootBySessionId.get(snap.header.id) ?? snap
        let rootEntry = rootAttachmentSets.get(root.header.id)
        if (!rootEntry) {
          const rootScan = root.header.id === snap.header.id
            ? scan
            : await this.getCachedSessionScan(root, signal)
          rootEntry = rootAttachmentSets.get(root.header.id)
          if (!rootEntry) {
            rootEntry = { title: rootScan.title, ids: new Set<string>() }
            rootAttachmentSets.set(root.header.id, rootEntry)
          }
        }
        for (const id of matchedIds) {
          rootEntry.ids.add(id)
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()))

    for (const rootEntry of rootAttachmentSets.values()) {
      for (const attId of rootEntry.ids) {
        let bucket = usage.get(attId)
        if (!bucket) {
          bucket = { count: 0, titles: [] }
          usage.set(attId, bucket)
        }
        bucket.count += 1
        if (bucket.titles.length < 3 && !bucket.titles.includes(rootEntry.title)) {
          bucket.titles.push(rootEntry.title)
        }
      }
    }

    return usage
  }

  private async resolveAttachments(
    refs: readonly RawAttachmentRef[],
    usageMap: ReadonlyMap<string, { count: number; titles: string[] }>,
  ): Promise<AttachmentCandidate[]> {
    if (refs.length === 0) return []

    // Read the attachment cache directory once per inspection instead of once per attachment.
    let cacheEntryNames: string[] = []
    try {
      const cacheEntries = await readdir(this.dshPaths.attachmentCacheDir, { withFileTypes: true })
      cacheEntryNames = cacheEntries.map(entry => entry.name)
    } catch {
      // Cache directory absent.
    }

    const results: AttachmentCandidate[] = []
    for (const ref of refs) {
      const match = ATTACHMENT_ID_RE.exec(ref.id)
      if (!match) continue
      const digest = match[1]
      if (!digest) continue
      const prefix = digest.slice(0, 2)

      const existingPathSet = new Set<string>()
      let totalSize = 0

      if (ref.kind === 'image') {
        const objPath = join(this.dshPaths.attachmentImagesDir, prefix, digest)
        const st = await safeLstat(objPath)
        if (st?.isFile()) {
          existingPathSet.add(objPath)
          totalSize += st.size
        }
      } else {
        const fileDir = join(this.dshPaths.attachmentFilesDir, prefix, digest)
        const namedPath = ref.name ? join(fileDir, ref.name) : undefined
        if (namedPath) {
          const st = await safeLstat(namedPath)
          if (st?.isFile()) {
            existingPathSet.add(namedPath)
            totalSize += st.size
          }
        }
        if (existingPathSet.size === 0) {
          try {
            const entries = await readdir(fileDir, { withFileTypes: true })
            for (const entry of entries) {
              if (!entry.isFile()) continue
              const candidate = join(fileDir, entry.name)
              const st = await safeLstat(candidate)
              if (st) {
                existingPathSet.add(candidate)
                totalSize += st.size
              }
            }
          } catch {
            // Directory absent.
          }
        }
        const canonicalObj = join(this.dshPaths.attachmentFileObjectsDir, prefix, digest)
        const canonicalStat = await safeLstat(canonicalObj)
        if (canonicalStat?.isFile()) {
          existingPathSet.add(canonicalObj)
          if (totalSize === 0) totalSize += canonicalStat.size
        }
      }

      // Check resized image cache variants matching `<digest>*`.
      for (const entryName of cacheEntryNames) {
        if (entryName.includes(digest)) {
          const p = join(this.dshPaths.attachmentCacheDir, entryName)
          const st = await safeLstat(p)
          if (st) {
            existingPathSet.add(p)
            totalSize += st.size
          }
        }
      }

      if (existingPathSet.size === 0) continue
      const [primaryPath, ...extraPaths] = [...existingPathSet]
      if (!primaryPath) continue

      const usage = usageMap.get(ref.id)
      const sharedCount = usage?.count ?? 0
      results.push({
        id: ref.id,
        kind: ref.kind,
        source: ref.source,
        name: ref.name ?? basename(primaryPath),
        path: primaryPath,
        extraPaths,
        sizeBytes: totalSize,
        sharedByOtherSessions: sharedCount > 0,
        sharedCount,
        ...(usage && usage.titles.length > 0 ? { sharedSessionTitles: usage.titles } : {}),
      })
    }
    return results
  }

  private async resolveArtifacts(
    rawRefs: readonly RawArtifactRef[],
    cwd?: string,
  ): Promise<ArtifactCandidate[]> {
    const cwdCmp = cwd ? comparablePath(cwd) : undefined
    const seenPaths = new Set<string>()
    const candidates: Array<{ resolvedPath: string; sourceTool: string }> = []

    for (const ref of rawRefs) {
      let resolvedPath: string
      if (isAbsolute(ref.rawPath)) {
        resolvedPath = resolve(ref.rawPath)
      } else if (cwd) {
        resolvedPath = resolve(cwd, ref.rawPath)
      } else {
        continue
      }

      const cmp = comparablePath(resolvedPath)
      if (seenPaths.has(cmp)) continue
      seenPaths.add(cmp)
      if (cwdCmp && cmp === cwdCmp) continue
      if (isProtectedSystemPath(resolvedPath, this.dshPaths)) continue
      if (isSubPathOrEqual(this.dshPaths.sessionsDir, resolvedPath)) continue
      if (isSubPathOrEqual(this.dshPaths.attachmentsRoot, resolvedPath)) continue

      candidates.push({ resolvedPath, sourceTool: ref.sourceTool })
    }

    const resolved = await mapWithConcurrency(candidates, 8, async ({ resolvedPath, sourceTool }): Promise<ArtifactCandidate | undefined> => {
      const st = await safeLstat(resolvedPath)
      if (!st || st.isSymbolicLink()) return undefined

      const kind = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : undefined
      if (!kind) return undefined

      const sizeBytes = kind === 'file'
        ? st.size
        : (await computePathSize(resolvedPath, 500)).sizeBytes

      const rel = cwd && isSubPathOrEqual(cwd, resolvedPath)
        ? (relative(cwd, resolvedPath) || resolvedPath)
        : resolvedPath

      return {
        path: resolvedPath,
        relativePath: rel,
        kind,
        sizeBytes,
        sourceTool,
      }
    })

    return resolved
      .filter((item): item is ArtifactCandidate => item !== undefined)
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  }

  private resolveWorkspaceMainDir(
    ws: MinimalWorkspace,
    diskEnvDirs: ReadonlyMap<string, string>,
  ): string | undefined {
    // DSH 0.3.x stores `path` directly on the Workspace object.
    if (typeof ws.path === 'string' && ws.path.length > 0) {
      return ws.path
    }
    // DSH 0.4.x replaced `path` with `defaultEnvironmentId` resolved via `environments`.
    const envId = ws.defaultEnvironmentId
    if (typeof envId !== 'string' || envId.length === 0) {
      return undefined
    }
    const envStore = this.deps.workspaceRegistry.environments
    if (envStore?.mainDirectory) {
      try {
        const dir = envStore.mainDirectory(envId)
        if (typeof dir === 'string' && dir.length > 0) return dir
      } catch {
        // Environment may be unavailable or unknown; fall through to get() / disk fallback.
      }
    }
    if (envStore?.get) {
      try {
        const env = envStore.get(envId)
        const dir = env?.resources?.find(
          r => r?.kind === 'dir' && typeof r.path === 'string' && r.path.length > 0,
        )?.path
        if (dir) return dir
      } catch {
        // Fall through to disk fallback.
      }
    }
    return diskEnvDirs.get(envId)
  }

  private async resolveWorkspaceCandidate(
    sessionId: string,
    familyIdSet: ReadonlySet<string>,
    cwd: string | undefined,
    allSnapshots: readonly MinimalSessionSnapshot[],
    signal?: AbortSignal,
    skipWorkspaceSize = false,
  ): Promise<WorkspaceCandidate | undefined> {
    if (!cwd) return undefined
    const resolvedCwd = resolve(cwd)
    if (isProtectedSystemPath(resolvedCwd, this.dshPaths)) return undefined

    const cmpCwd = comparablePath(resolvedCwd)
    const workspaces = this.deps.workspaceRegistry.list()
    const storeMeta = await this.readWorkspaceStoreMeta()

    const matchesCwd = (ws: MinimalWorkspace): boolean => {
      const mainDir = this.resolveWorkspaceMainDir(ws, storeMeta.environmentMainDirs)
      return typeof mainDir === 'string' && mainDir.length > 0 && comparablePath(mainDir) === cmpCwd
    }

    const bySession = this.deps.workspaceRegistry.resolveBySession?.(sessionId)
    const matched = (bySession && matchesCwd(bySession))
      ? bySession
      : workspaces.find(matchesCwd)

    const defaultWorkspaceId = storeMeta.defaultWorkspaceId
    const isDefaultWorkspace = matched !== undefined
      ? (defaultWorkspaceId !== undefined ? matched.id === defaultWorkspaceId : matched.title === 'default-workspace')
      : basename(resolvedCwd) === 'default-workspace'

    // Count only independent user conversations sharing this workspace (exclude
    // current session, its descendant subagents, and any other internal subagents).
    const matchingOthers = allSnapshots
      .filter(snap =>
        !familyIdSet.has(snap.header.id)
        && snap.header.origin !== 'subagent'
        && typeof snap.header.cwd === 'string'
        && snap.header.cwd.length > 0
        && comparablePath(snap.header.cwd) === cmpCwd,
      )
      .sort((a, b) => b.header.createdAt - a.header.createdAt)

    const otherSessionCount = matchingOthers.length
    const sampleScans = await Promise.all(
      matchingOthers.slice(0, 6).map(sample => this.getCachedSessionScan(sample, signal)),
    )
    const titleSet = new Set<string>()
    for (const scan of sampleScans) {
      if (titleSet.size >= 3) break
      if (scan.title) titleSet.add(scan.title)
    }
    const otherSessionSampleTitles = [...titleSet]

    const st = await safeLstat(resolvedCwd)
    const exists = st?.isDirectory() === true
    const sizeEstimate = exists && !skipWorkspaceSize
      ? await computePathSize(resolvedCwd, 1500)
      : undefined

    return {
      path: resolvedCwd,
      exists,
      isDefaultWorkspace,
      ...(matched ? { workspaceId: matched.id, workspaceTitle: matched.title } : {}),
      otherSessionCount,
      ...(otherSessionSampleTitles.length > 0 ? { otherSessionSampleTitles } : {}),
      ...(sizeEstimate ? { approxSizeBytes: sizeEstimate.sizeBytes, truncatedSize: sizeEstimate.truncated } : {}),
    }
  }

  private async readWorkspaceStoreMeta(): Promise<{
    defaultWorkspaceId?: string
    environmentMainDirs: Map<string, string>
  }> {
    const environmentMainDirs = new Map<string, string>()
    try {
      const raw = await readFile(join(this.dshPaths.storagesDir, 'workspace.json'), 'utf8')
      const parsed = JSON.parse(raw) as {
        global?: { defaultWorkspaceId?: unknown }
        tables?: {
          environments?: Record<string, { resources?: Array<{ kind?: unknown; path?: unknown }> }>
        }
      }
      const id = parsed?.global?.defaultWorkspaceId
      const defaultWorkspaceId = typeof id === 'string' && id.length > 0 ? id : undefined

      const envs = parsed?.tables?.environments
      if (envs && typeof envs === 'object') {
        for (const [envId, envRecord] of Object.entries(envs)) {
          const resources = envRecord?.resources
          if (!Array.isArray(resources)) continue
          const dir = resources.find(
            r => r?.kind === 'dir' && typeof r.path === 'string' && r.path.length > 0,
          )?.path
          if (typeof dir === 'string') {
            environmentMainDirs.set(envId, dir)
          }
        }
      }

      return {
        ...(defaultWorkspaceId !== undefined ? { defaultWorkspaceId } : {}),
        environmentMainDirs,
      }
    } catch {
      return { environmentMainDirs }
    }
  }

  private async resolveActivity(sessionId: string): Promise<SessionActivitySummary> {
    const kinds = new Set<string>()
    if (this.deps.checkSessionActivity) {
      try {
        const items = await this.deps.checkSessionActivity(sessionId)
        for (const item of items) {
          if (item && typeof item.kind === 'string') kinds.add(item.kind)
        }
      } catch {
        // Ignore activity listener error during inspection.
      }
    }
    return {
      active: kinds.size > 0,
      kinds: [...kinds],
    }
  }
}

async function safeLstat(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch {
    return undefined
  }
}

function extractTitle(events: readonly MinimalSessionEvent[], fallbackId: string): string {
  let latestTitle: string | undefined
  let firstUserSnippet: string | undefined

  for (const event of events) {
    const type = event.type
    const data = event.data as Record<string, unknown> | null | undefined
    if (!data || typeof data !== 'object') continue

    if (type.includes('title') && typeof data['title'] === 'string' && data['title'].trim().length > 0) {
      latestTitle = data['title'].trim()
    }

    if (firstUserSnippet === undefined && type === 'user/message') {
      const text = extractTextFromUnknown(data)
      if (text) {
        const line = text.replace(/\s+/gu, ' ').trim()
        if (line.length > 0) {
          firstUserSnippet = line.length > 60 ? `${line.slice(0, 57)}...` : line
        }
      }
    }
  }

  return latestTitle ?? firstUserSnippet ?? fallbackId
}

function extractTextFromUnknown(value: unknown, depth = 0): string | undefined {
  if (depth > 5 || value === null || value === undefined) return undefined
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractTextFromUnknown(item, depth + 1)
      if (found) return found
    }
    return undefined
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (obj['type'] === 'text' && typeof obj['text'] === 'string') return obj['text']
    if (typeof obj['text'] === 'string') return obj['text']
    if (obj['content'] !== undefined) return extractTextFromUnknown(obj['content'], depth + 1)
    if (obj['message'] !== undefined) return extractTextFromUnknown(obj['message'], depth + 1)
  }
  return undefined
}

export function extractAttachments(
  events: readonly MinimalSessionEvent[],
  isSubagent = false,
): RawAttachmentRef[] {
  const byId = new Map<string, RawAttachmentRef>()

  function walk(node: unknown, source: AttachmentSource, depth: number): void {
    if (depth > 10 || node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node) walk(item, source, depth + 1)
      return
    }
    if (typeof node !== 'object') return

    const obj = node as Record<string, unknown>
    const attachmentId = obj['attachmentId']
    if (typeof attachmentId === 'string' && ATTACHMENT_ID_RE.test(attachmentId)) {
      const isImage = typeof obj['mediaType'] === 'string'
        || obj['type'] === 'image'
        || obj['kind'] === 'image'
        || typeof obj['width'] === 'number'
      const kind: 'image' | 'file' = isImage ? 'image' : 'file'
      const name = typeof obj['name'] === 'string' && obj['name'].length > 0 ? obj['name'] : undefined
      const prev = byId.get(attachmentId)
      const mergedSource: AttachmentSource = prev?.source === 'user' || source === 'user' ? 'user' : 'agent'
      const mergedName = prev?.name ?? name
      byId.set(attachmentId, {
        id: attachmentId,
        kind,
        source: mergedSource,
        ...(mergedName ? { name: mergedName } : {}),
      })
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') walk(val, source, depth + 1)
    }
  }

  for (const event of events) {
    const source: AttachmentSource = !isSubagent && event.type === 'user/message' ? 'user' : 'agent'
    walk(event.data, source, 0)
  }
  return [...byId.values()]
}

function mergeRawAttachments(...lists: readonly (readonly RawAttachmentRef[])[]): RawAttachmentRef[] {
  const byId = new Map<string, RawAttachmentRef>()
  for (const list of lists) {
    for (const item of list) {
      const prev = byId.get(item.id)
      if (!prev) {
        byId.set(item.id, item)
      } else {
        const mergedSource: AttachmentSource = prev.source === 'user' || item.source === 'user' ? 'user' : 'agent'
        const mergedName = prev.name ?? item.name
        byId.set(item.id, {
          id: item.id,
          kind: prev.kind,
          source: mergedSource,
          ...(mergedName ? { name: mergedName } : {}),
        })
      }
    }
  }
  return [...byId.values()]
}

export function extractArtifacts(events: readonly MinimalSessionEvent[]): RawArtifactRef[] {
  const refs: RawArtifactRef[] = []

  function tryCollectToolArgs(toolName: string, rawArgs: unknown): void {
    if (!FILE_CREATION_TOOL_RE.test(toolName)) return
    let argsObj: Record<string, unknown> | undefined
    if (typeof rawArgs === 'string') {
      try {
        const parsed = JSON.parse(rawArgs) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          argsObj = parsed as Record<string, unknown>
        }
      } catch {
        return
      }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      argsObj = rawArgs as Record<string, unknown>
    }
    if (!argsObj) return

    for (const key of PATH_ARG_KEYS) {
      const value = argsObj[key]
      if (typeof value === 'string' && value.trim().length > 0 && !value.includes('\0')) {
        refs.push({ rawPath: value.trim(), sourceTool: toolName })
      }
    }
  }

  function walk(node: unknown, depth: number): void {
    if (depth > 10 || node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    if (typeof node !== 'object') return

    const obj = node as Record<string, unknown>

    const toolName = typeof obj['name'] === 'string'
      ? obj['name']
      : typeof obj['toolName'] === 'string'
        ? obj['toolName']
        : typeof obj['function'] === 'object' && obj['function'] !== null && typeof (obj['function'] as Record<string, unknown>)['name'] === 'string'
          ? String((obj['function'] as Record<string, unknown>)['name'])
          : undefined

    if (toolName) {
      const fnObj = typeof obj['function'] === 'object' && obj['function'] !== null
        ? (obj['function'] as Record<string, unknown>)
        : undefined
      const argsCandidate = obj['arguments'] ?? obj['input'] ?? obj['args'] ?? fnObj?.['arguments']
      if (argsCandidate !== undefined) {
        tryCollectToolArgs(toolName, argsCandidate)
      }
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') walk(val, depth + 1)
    }
  }

  for (const event of events) {
    walk(event.data, 0)
  }
  return refs
}
