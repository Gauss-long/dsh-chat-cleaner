import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveDshPaths } from '../src/host/dsh-paths.ts'
import { SessionActiveConflictError, SessionDeleter } from '../src/host/deleter.ts'
import { SessionInspector, type MinimalSessionEvent, type MinimalSessionSnapshot } from '../src/host/inspector.ts'
import { pruneOrphanArchivedSessions, readPrunedSessionIds } from '../src/host/pruner.ts'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('SessionDeleter & pruner', () => {
  it('deletes session, projection cache, authorized artifacts, skips shared attachments, and prunes orphan archived ids', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-delete-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const workspaceDir = join(root, 'ws')
    await mkdir(workspaceDir, { recursive: true })
    const artifactFile = join(workspaceDir, 'generated.txt')
    const keptFile = join(workspaceDir, 'keep.txt')
    await writeFile(artifactFile, 'hello', 'utf8')
    await writeFile(keptFile, 'keep-me', 'utf8')

    const s1Dir = join(dshPaths.sessionsDir, 'bucket', 'sess-1')
    const s1SubDir = join(dshPaths.sessionsDir, 'bucket', 'sess-1-sub')
    await mkdir(s1Dir, { recursive: true })
    await mkdir(s1SubDir, { recursive: true })
    const s1Log = join(s1Dir, 'session.jsonl')
    const s1SubLog = join(s1SubDir, 'session.jsonl')
    await writeFile(s1Log, 'data', 'utf8')
    await writeFile(s1SubLog, 'subdata', 'utf8')

    await mkdir(dshPaths.projCacheSessionsDir, { recursive: true })
    const projCache = join(dshPaths.projCacheSessionsDir, 'sess-1.json')
    await writeFile(projCache, '{}', 'utf8')

    const exclHex = 'c'.repeat(64)
    const exclId = `sha256:${exclHex}`
    const exclPath = join(dshPaths.attachmentImagesDir, 'cc', exclHex)
    await mkdir(join(dshPaths.attachmentImagesDir, 'cc'), { recursive: true })
    await writeFile(exclPath, Buffer.from('img'))

    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'sess-1',
        {
          snapshot: {
            header: { id: 'sess-1', createdAt: 1700000000000, cwd: workspaceDir },
            revision: 'rev-1',
            location: { kind: 'jsonl', path: s1Log },
          },
          events: [
            { type: 'session/title', data: { title: 'Delete Me' } },
            { type: 'user/message', data: { content: [{ type: 'image', attachmentId: exclId }] } },
            { type: 'assistant/message', data: { toolCalls: [{ name: 'write_file', arguments: { path: artifactFile } }] } },
          ],
        },
      ],
      [
        'sess-1-sub',
        {
          snapshot: {
            header: {
              id: 'sess-1-sub',
              createdAt: 1700000000500,
              cwd: workspaceDir,
              origin: 'subagent',
              parentSession: 'sess-1',
            },
            revision: 'rev-sub',
            location: { kind: 'jsonl', path: s1SubLog },
          },
          events: [],
        },
      ],
    ])

    let activeFlag = true
    const archived = new Set<string>()
    const deletedWorkspaces: string[] = []

    const persistence = {
      async stat(id: string) {
        return records.get(id)?.snapshot
      },
      async list() {
        return [...records.values()].map(v => v.snapshot)
      },
      async open(id: string) {
        const rec = records.get(id)
        if (!rec) throw new Error('missing')
        return {
          async read(offset = 0, length = 1000) {
            return { events: rec.events.slice(offset, offset + length) }
          },
          async close() {},
        }
      },
      async flush() {},
    }

    const inspector = new SessionInspector(
      {
        sessionPersistence: persistence,
        workspaceRegistry: {
          list: () => [{ id: 'ws-1', path: workspaceDir, title: 'ws', sessionIds: ['sess-1'] }],
        },
        checkSessionActivity: async () => (activeFlag ? [{ kind: 'turn' }] : []),
      },
      dshPaths,
    )

    const deleter = new SessionDeleter(
      inspector,
      {
        sessionPersistence: persistence,
        workspaceRegistry: {
          async archiveSession(id) {
            archived.add(id)
          },
          async delete(wsId) {
            deletedWorkspaces.push(wsId)
            return true
          },
        },
      },
      dshPaths,
    )

    // Refuses active session without forceStopActive
    await expect(
      deleter.deleteSession({
        sessionId: 'sess-1',
        mode: 'permanent',
        attachmentIds: [exclId],
        artifactPaths: [artifactFile, keptFile],
        deleteWorkspace: false,
      }),
    ).rejects.toBeInstanceOf(SessionActiveConflictError)

    // Proceeds with forceStopActive, ignores unauthorized keptFile
    activeFlag = false
    const response = await deleter.deleteSession({
      sessionId: 'sess-1',
      mode: 'permanent',
      attachmentIds: [exclId],
      artifactPaths: [artifactFile, keptFile],
      deleteWorkspace: false,
      forceStopActive: true,
    })

    expect(archived.has('sess-1')).toBe(true)
    expect(existsSync(s1Dir)).toBe(false)
    expect(existsSync(s1SubDir)).toBe(false)
    expect(existsSync(projCache)).toBe(false)
    expect(existsSync(exclPath)).toBe(false)
    expect(existsSync(artifactFile)).toBe(false)
    expect(existsSync(keptFile)).toBe(true)
    expect(existsSync(workspaceDir)).toBe(true)
    expect(deletedWorkspaces).toHaveLength(0)
    expect(response.failed).toHaveLength(0)
    expect(await readPrunedSessionIds(dshPaths)).toEqual(['sess-1', 'sess-1-sub'])

    // Simulate next startup after physical session log is gone
    records.delete('sess-1')
    records.delete('sess-1-sub')
    const unarchived: string[] = []
    const pruned = await pruneOrphanArchivedSessions(
      {
        sessionPersistence: persistence,
        workspaceRegistry: {
          get archivedSessionIds() {
            return [...archived]
          },
          async unarchiveSession(id) {
            archived.delete(id)
            unarchived.push(id)
          },
        },
      },
      dshPaths,
    )

    expect(pruned).toBe(1)
    expect(unarchived).toEqual(['sess-1'])
    expect(await readPrunedSessionIds(dshPaths)).toEqual([])
  })

  it('reuses cached inspection on delete with fresh activity checks, re-inspects on revision change, and invalidates cache after delete', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-cache-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const s1Dir = join(dshPaths.sessionsDir, 'bucket', 'sess-cache')
    await mkdir(s1Dir, { recursive: true })
    const s1Log = join(s1Dir, 'session.jsonl')
    await writeFile(s1Log, 'data', 'utf8')

    let revision = 'rev-1'
    let activeFlag = false
    let listCalls = 0
    let openCalls = 0
    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'sess-cache',
        {
          snapshot: {
            header: { id: 'sess-cache', createdAt: 1700000000000 },
            revision,
            location: { kind: 'jsonl', path: s1Log },
          },
          events: [{ type: 'session/title', data: { title: 'Cache Test' } }],
        },
      ],
    ])

    const persistence = {
      async stat(id: string) {
        const rec = records.get(id)
        if (!rec) return undefined
        return { ...rec.snapshot, revision }
      },
      async list() {
        listCalls += 1
        return [...records.values()].map(v => ({ ...v.snapshot, revision }))
      },
      async open(id: string) {
        openCalls += 1
        const rec = records.get(id)
        if (!rec) throw new Error('missing')
        return {
          async read(offset = 0, length = 1000) {
            return { events: rec.events.slice(offset, offset + length) }
          },
          async close() {},
        }
      },
      async flush() {},
    }

    const inspector = new SessionInspector(
      {
        sessionPersistence: persistence,
        workspaceRegistry: { list: () => [] },
        checkSessionActivity: async () => (activeFlag ? [{ kind: 'turn' }] : []),
      },
      dshPaths,
    )

    const deleter = new SessionDeleter(
      inspector,
      {
        sessionPersistence: persistence,
        workspaceRegistry: {
          async archiveSession() {},
          async delete() {
            return true
          },
        },
      },
      dshPaths,
    )

    // 1. Initial inspect populates cache.
    const inspected = await inspector.inspect('sess-cache')
    expect(inspected?.title).toBe('Cache Test')
    expect(listCalls).toBe(1)
    expect(openCalls).toBe(1)

    // 2. deleteSession reuses cached inspection without re-running list()/open(),
    //    yet still checks fresh activity and blocks deletion.
    activeFlag = true
    await expect(
      deleter.deleteSession({
        sessionId: 'sess-cache',
        mode: 'permanent',
        attachmentIds: [],
        artifactPaths: [],
        deleteWorkspace: false,
      }),
    ).rejects.toBeInstanceOf(SessionActiveConflictError)
    expect(listCalls).toBe(1)
    expect(openCalls).toBe(1)

    // 3. Revision change forces re-inspection before deleting.
    activeFlag = false
    revision = 'rev-2'
    const deletedRes = await deleter.deleteSession({
      sessionId: 'sess-cache',
      mode: 'permanent',
      attachmentIds: [],
      artifactPaths: [],
      deleteWorkspace: false,
    })
    expect(listCalls).toBe(2)
    expect(openCalls).toBe(2)
    expect(deletedRes.failed).toHaveLength(0)
    expect(existsSync(s1Dir)).toBe(false)

    // 4. After delete, cache is invalidated (even if persistence still returned the snapshot).
    const afterInspect = await inspector.inspectForDelete('sess-cache')
    expect(afterInspect).toBeDefined()
    expect(listCalls).toBe(3)
    expect(openCalls).toBe(3)
  })
})
