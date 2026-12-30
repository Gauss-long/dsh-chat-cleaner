import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveDshPaths } from '../src/host/dsh-paths.ts'
import { SessionInspector, type MinimalSessionEvent, type MinimalSessionSnapshot } from '../src/host/inspector.ts'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeMockPersistence(
  records: Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>,
) {
  return {
    async stat(id: string) {
      return records.get(id)?.snapshot
    },
    async list() {
      return [...records.values()].map(item => item.snapshot)
    },
    async open(id: string) {
      const rec = records.get(id)
      if (!rec) throw new Error(`Missing ${id}`)
      return {
        async read(offset = 0, length = 1000) {
          return { events: rec.events.slice(offset, offset + length) }
        },
        async close() {},
      }
    },
    async flush() {},
  }
}

describe('SessionInspector', () => {
  it('folds descendant subagents into session cleanup, deduplicates attachments/artifacts, and excludes subagents from workspace counts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-inspect-'))
    tempRoots.push(root)

    const dshHome = join(root, '.dsh')
    const dshPaths = resolveDshPaths(dshHome)
    const workspaceDir = join(root, 'workspace-a')
    await mkdir(workspaceDir, { recursive: true })

    // Create generated artifacts in workspaceDir
    const genFile = join(workspaceDir, 'report.md')
    const genDir = join(workspaceDir, 'build-output')
    await mkdir(genDir, { recursive: true })
    await writeFile(genFile, '# Report\nHello', 'utf8')
    await writeFile(join(genDir, 'artifact.txt'), '123456', 'utf8')

    // Create session directories & projcache (main + subagent + independent session)
    const s1Dir = join(dshPaths.sessionsDir, 'bucket-a', 'sess-1')
    const s1SubDir = join(dshPaths.sessionsDir, 'bucket-a', 'sess-1-sub')
    const s2Dir = join(dshPaths.sessionsDir, 'bucket-a', 'sess-2')
    await mkdir(s1Dir, { recursive: true })
    await mkdir(s1SubDir, { recursive: true })
    await mkdir(s2Dir, { recursive: true })
    const s1Log = join(s1Dir, 'session.jsonl')
    const s1SubLog = join(s1SubDir, 'session.jsonl')
    const s2Log = join(s2Dir, 'session.jsonl')
    await writeFile(s1Log, '{"type":"header"}\n', 'utf8')
    await writeFile(s1SubLog, '{"type":"sub"}\n', 'utf8')
    await writeFile(s2Log, '{"type":"header"}\n', 'utf8')

    await mkdir(dshPaths.projCacheSessionsDir, { recursive: true })
    await writeFile(join(dshPaths.projCacheSessionsDir, 'sess-1.json'), '{"seq":1}', 'utf8')
    await writeFile(join(dshPaths.projCacheSessionsDir, 'sess-1-sub.json'), '{"seq":1}', 'utf8')

    // Attachments:
    // - exclusiveHex: referenced by main user/message AND subagent -> source 'user', still EXCLUSIVE!
    // - agentHex: referenced only in main tool/result + subagent -> source 'agent', EXCLUSIVE!
    // - sharedHex: referenced by main user/message and independent sess-2 -> source 'user', SHARED (count 1)
    const exclusiveHex = 'a'.repeat(64)
    const sharedHex = 'b'.repeat(64)
    const agentHex = 'd'.repeat(64)
    const exclusiveId = `sha256:${exclusiveHex}`
    const sharedId = `sha256:${sharedHex}`
    const agentId = `sha256:${agentHex}`

    await mkdir(join(dshPaths.attachmentImagesDir, 'aa'), { recursive: true })
    await writeFile(join(dshPaths.attachmentImagesDir, 'aa', exclusiveHex), Buffer.from('img-bytes'))

    await mkdir(join(dshPaths.attachmentImagesDir, 'dd'), { recursive: true })
    await writeFile(join(dshPaths.attachmentImagesDir, 'dd', agentHex), Buffer.from('agent-img-bytes'))

    await mkdir(join(dshPaths.attachmentFilesDir, 'bb', sharedHex), { recursive: true })
    await writeFile(join(dshPaths.attachmentFilesDir, 'bb', sharedHex, 'spec.pdf'), Buffer.from('pdf-bytes'))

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
            { type: 'session/title', data: { title: 'Test Cleanup Session' } },
            {
              type: 'user/message',
              data: {
                content: [
                  { type: 'image', attachmentId: exclusiveId, mediaType: 'image/png', name: 'shot.png' },
                  { type: 'file', attachmentId: sharedId, name: 'spec.pdf' },
                ],
              },
            },
            {
              type: 'tool/result',
              data: {
                message: {
                  content: [{ type: 'image', attachmentId: agentId, mediaType: 'image/png', name: 'preview.png' }],
                },
              },
            },
            {
              type: 'assistant/message',
              data: {
                toolCalls: [
                  { name: 'write_file', arguments: JSON.stringify({ path: 'report.md' }) },
                  { name: 'write_file', arguments: { path: 'missing.txt' } },
                ],
              },
            },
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
          events: [
            {
              type: 'user/message',
              data: {
                content: [{ type: 'image', attachmentId: exclusiveId, mediaType: 'image/png', name: 'shot.png' }],
              },
            },
            {
              type: 'assistant/message',
              data: {
                toolCalls: [
                  { name: 'write_file', arguments: { path: 'report.md' } },
                  { name: 'make_directory', arguments: { directory: genDir } },
                ],
              },
            },
          ],
        },
      ],
      [
        'sess-2',
        {
          snapshot: {
            header: { id: 'sess-2', createdAt: 1700000001000, cwd: workspaceDir },
            revision: 'rev-2',
            location: { kind: 'jsonl', path: s2Log },
          },
          events: [
            { type: 'session/title', data: { title: 'Another Chat In Workspace' } },
            {
              type: 'user/message',
              data: {
                content: [{ type: 'file', attachmentId: sharedId, name: 'spec.pdf' }],
              },
            },
          ],
        },
      ],
    ])

    const inspector = new SessionInspector(
      {
        sessionPersistence: makeMockPersistence(records),
        workspaceRegistry: {
          list: () => [{ id: 'ws-1', path: workspaceDir, title: 'workspace-a', sessionIds: ['sess-1', 'sess-2'] }],
        },
        checkSessionActivity: async () => [],
      },
      dshPaths,
    )

    const result = await inspector.inspect('sess-1')
    expect(result).toBeDefined()
    expect(result?.title).toBe('Test Cleanup Session')
    expect(result?.sessionDir).toBe(s1Dir)
    expect(result?.subagentSessionIds).toEqual(['sess-1-sub'])
    expect(result?.subagentSessionDirs).toEqual([s1SubDir])
    expect(result?.projCachePaths).toHaveLength(2)

    expect(result?.attachments).toHaveLength(3)
    const excl = result?.attachments.find(a => a.id === exclusiveId)
    const shrd = result?.attachments.find(a => a.id === sharedId)
    const agnt = result?.attachments.find(a => a.id === agentId)
    expect(excl?.source).toBe('user')
    expect(excl?.sharedByOtherSessions).toBe(false)
    expect(excl?.sharedCount).toBe(0)
    expect(agnt?.source).toBe('agent')
    expect(agnt?.sharedByOtherSessions).toBe(false)
    expect(shrd?.source).toBe('user')
    expect(shrd?.sharedByOtherSessions).toBe(true)
    expect(shrd?.sharedCount).toBe(1)
    expect(shrd?.sharedSessionTitles).toEqual(['Another Chat In Workspace'])

    expect(result?.artifacts.map(a => a.relativePath)).toEqual(['build-output', 'report.md'])
    expect(result?.workspace?.otherSessionCount).toBe(1)
    expect(result?.workspace?.otherSessionSampleTitles).toEqual(['Another Chat In Workspace'])
    expect(result?.workspace?.exists).toBe(true)
  })

  it('works cleanly when a conversation has no subagents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-nosub-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const sDir = join(dshPaths.sessionsDir, 'bucket', 'solo')
    await mkdir(sDir, { recursive: true })
    const sLog = join(sDir, 'session.jsonl')
    await writeFile(sLog, '{"type":"header"}\n', 'utf8')

    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'solo',
        {
          snapshot: {
            header: { id: 'solo', createdAt: 1700000000000 },
            revision: 'rev-solo',
            location: { kind: 'jsonl', path: sLog },
          },
          events: [{ type: 'session/title', data: { title: 'Solo Chat' } }],
        },
      ],
    ])

    const inspector = new SessionInspector(
      {
        sessionPersistence: makeMockPersistence(records),
        workspaceRegistry: { list: () => [] },
      },
      dshPaths,
    )

    const result = await inspector.inspect('solo')
    expect(result).toBeDefined()
    expect(result?.subagentSessionIds).toEqual([])
    expect(result?.subagentSessionDirs).toEqual([])
    expect(result?.attachments).toEqual([])
    expect(result?.artifacts).toEqual([])
    expect(result?.workspace).toBeUndefined()
  })

  it('skips scanning unrelated historical sessions when the target conversation has no attachments', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-zero-att-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const s1Dir = join(dshPaths.sessionsDir, 'bucket', 'target-no-att')
    const s2Dir = join(dshPaths.sessionsDir, 'bucket', 'other-heavy')
    await mkdir(s1Dir, { recursive: true })
    await mkdir(s2Dir, { recursive: true })
    const s1Log = join(s1Dir, 'session.jsonl')
    const s2Log = join(s2Dir, 'session.jsonl')
    await writeFile(s1Log, '{"type":"header"}\n', 'utf8')
    await writeFile(s2Log, '{"type":"header"}\n', 'utf8')

    const openedIds: string[] = []
    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'target-no-att',
        {
          snapshot: {
            header: { id: 'target-no-att', createdAt: 1700000000000 },
            revision: 'rev-1',
            location: { kind: 'jsonl', path: s1Log },
          },
          events: [{ type: 'session/title', data: { title: 'No Attachments' } }],
        },
      ],
      [
        'other-heavy',
        {
          snapshot: {
            header: { id: 'other-heavy', createdAt: 1700000001000 },
            revision: 'rev-other',
            location: { kind: 'jsonl', path: s2Log },
          },
          events: [{ type: 'session/title', data: { title: 'Unrelated Session' } }],
        },
      ],
    ])

    const basePersistence = makeMockPersistence(records)
    const inspector = new SessionInspector(
      {
        sessionPersistence: {
          ...basePersistence,
          async open(id: string) {
            openedIds.push(id)
            return await basePersistence.open(id)
          },
        },
        workspaceRegistry: { list: () => [] },
      },
      dshPaths,
    )

    const result = await inspector.inspect('target-no-att')
    expect(result?.attachments).toEqual([])
    expect(openedIds).toEqual(['target-no-att'])
  })

  it('persists scan-cache.json across instances and only re-scans sessions whose revision changed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-disk-cache-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const s1Dir = join(dshPaths.sessionsDir, 'bucket', 's1')
    const s2Dir = join(dshPaths.sessionsDir, 'bucket', 's2')
    const s3Dir = join(dshPaths.sessionsDir, 'bucket', 's3')
    await Promise.all([
      mkdir(s1Dir, { recursive: true }),
      mkdir(s2Dir, { recursive: true }),
      mkdir(s3Dir, { recursive: true }),
    ])
    const s1Log = join(s1Dir, 'session.jsonl')
    const s2Log = join(s2Dir, 'session.jsonl')
    const s3Log = join(s3Dir, 'session.jsonl')
    await Promise.all([
      writeFile(s1Log, '{"type":"header"}\n', 'utf8'),
      writeFile(s2Log, '{"type":"header"}\n', 'utf8'),
      writeFile(s3Log, '{"type":"header"}\n', 'utf8'),
    ])

    const sharedHex = 'e'.repeat(64)
    const sharedId = `sha256:${sharedHex}`
    await mkdir(join(dshPaths.attachmentImagesDir, 'ee'), { recursive: true })
    await writeFile(join(dshPaths.attachmentImagesDir, 'ee', sharedHex), Buffer.from('img'))

    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        's1',
        {
          snapshot: {
            header: { id: 's1', createdAt: 1700000000000 },
            revision: 'r1',
            location: { kind: 'jsonl', path: s1Log },
          },
          events: [
            { type: 'session/title', data: { title: 'Target' } },
            { type: 'user/message', data: { content: [{ type: 'image', attachmentId: sharedId, mediaType: 'image/png', name: 'a.png' }] } },
          ],
        },
      ],
      [
        's2',
        {
          snapshot: {
            header: { id: 's2', createdAt: 1700000001000 },
            revision: 'r2',
            location: { kind: 'jsonl', path: s2Log },
          },
          events: [
            { type: 'session/title', data: { title: 'Other Shared' } },
            { type: 'user/message', data: { content: [{ type: 'image', attachmentId: sharedId, mediaType: 'image/png', name: 'a.png' }] } },
          ],
        },
      ],
      [
        's3',
        {
          snapshot: {
            header: { id: 's3', createdAt: 1700000002000 },
            revision: 'r3',
            location: { kind: 'jsonl', path: s3Log },
          },
          events: [{ type: 'session/title', data: { title: 'Other Clean' } }],
        },
      ],
    ])

    const makeTrackingInspector = (opened: string[]) => {
      const base = makeMockPersistence(records)
      return new SessionInspector(
        {
          sessionPersistence: {
            ...base,
            async open(id: string) {
              opened.push(id)
              return await base.open(id)
            },
          },
          workspaceRegistry: { list: () => [] },
        },
        dshPaths,
      )
    }

    // First instance scans s1, s2, s3 and persists scan-cache.json.
    const opened1: string[] = []
    const inspector1 = makeTrackingInspector(opened1)
    const res1 = await inspector1.inspect('s1')
    expect(res1?.attachments[0]?.sharedCount).toBe(1)
    expect(res1?.attachments[0]?.sharedSessionTitles).toEqual(['Other Shared'])
    expect(opened1.sort()).toEqual(['s1', 's2', 's3'])
    expect(existsSync(dshPaths.scanCacheFile)).toBe(true)

    // Brand-new instance loads scan-cache.json and skips opening unchanged s2 & s3.
    const opened2: string[] = []
    const inspector2 = makeTrackingInspector(opened2)
    const res2 = await inspector2.inspect('s1')
    expect(res2?.attachments[0]?.sharedCount).toBe(1)
    expect(res2?.attachments[0]?.sharedSessionTitles).toEqual(['Other Shared'])
    expect(opened2).toEqual(['s1'])

    // Bump s3's revision to add the shared attachment: only s1 and s3 should be opened.
    records.set('s3', {
      snapshot: {
        header: { id: 's3', createdAt: 1700000002000 },
        revision: 'r3-updated',
        location: { kind: 'jsonl', path: s3Log },
      },
      events: [
        { type: 'session/title', data: { title: 'Other Now Shared' } },
        { type: 'user/message', data: { content: [{ type: 'image', attachmentId: sharedId, mediaType: 'image/png', name: 'a.png' }] } },
      ],
    })
    const opened3: string[] = []
    const inspector3 = makeTrackingInspector(opened3)
    const res3 = await inspector3.inspect('s1')
    expect(res3?.attachments[0]?.sharedCount).toBe(2)
    expect([...(res3?.attachments[0]?.sharedSessionTitles ?? [])].sort()).toEqual(['Other Now Shared', 'Other Shared'])
    expect(opened3.sort()).toEqual(['s1', 's3'])
  })

  it('warmSessionCache pre-populates scan-cache.json so subsequent inspect skips other sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-warm-cache-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const s1Dir = join(dshPaths.sessionsDir, 'bucket', 'w1')
    const s2Dir = join(dshPaths.sessionsDir, 'bucket', 'w2')
    await mkdir(s1Dir, { recursive: true })
    await mkdir(s2Dir, { recursive: true })
    const s1Log = join(s1Dir, 'session.jsonl')
    const s2Log = join(s2Dir, 'session.jsonl')
    await writeFile(s1Log, '{"type":"header"}\n', 'utf8')
    await writeFile(s2Log, '{"type":"header"}\n', 'utf8')

    const imgHex = 'f'.repeat(64)
    const imgId = `sha256:${imgHex}`
    await mkdir(join(dshPaths.attachmentImagesDir, 'ff'), { recursive: true })
    await writeFile(join(dshPaths.attachmentImagesDir, 'ff', imgHex), Buffer.from('img'))

    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'w1',
        {
          snapshot: {
            header: { id: 'w1', createdAt: 1700000000000 },
            revision: 'rw1',
            location: { kind: 'jsonl', path: s1Log },
          },
          events: [
            { type: 'session/title', data: { title: 'Warm Target' } },
            { type: 'user/message', data: { content: [{ type: 'image', attachmentId: imgId, mediaType: 'image/png', name: 'w.png' }] } },
          ],
        },
      ],
      [
        'w2',
        {
          snapshot: {
            header: { id: 'w2', createdAt: 1700000001000 },
            revision: 'rw2',
            location: { kind: 'jsonl', path: s2Log },
          },
          events: [
            { type: 'session/title', data: { title: 'Warm Peer' } },
            { type: 'user/message', data: { content: [{ type: 'image', attachmentId: imgId, mediaType: 'image/png', name: 'w.png' }] } },
          ],
        },
      ],
    ])

    const openedDuringInspect: string[] = []
    const base = makeMockPersistence(records)
    let tracking = false
    const inspector = new SessionInspector(
      {
        sessionPersistence: {
          ...base,
          async open(id: string) {
            if (tracking) openedDuringInspect.push(id)
            return await base.open(id)
          },
        },
        workspaceRegistry: { list: () => [] },
      },
      dshPaths,
    )

    await inspector.warmSessionCache()
    expect(existsSync(dshPaths.scanCacheFile)).toBe(true)

    tracking = true
    const result = await inspector.inspect('w1')
    expect(result?.attachments[0]?.sharedCount).toBe(1)
    expect(result?.attachments[0]?.sharedSessionTitles).toEqual(['Warm Peer'])
    expect(openedDuringInspect).toEqual(['w1'])
  })

  it('supports DSH 0.4.x workspaces using defaultEnvironmentId, environments.mainDirectory, and resolveBySession', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-v04-ws-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const workspaceDir = join(root, 'shared-dir')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(dshPaths.storagesDir, { recursive: true })
    await writeFile(
      join(dshPaths.storagesDir, 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 3 },
        global: { defaultWorkspaceId: 'ws-owner' },
        tables: {
          environments: {
            'env-1': { resources: [{ kind: 'dir', path: workspaceDir }] },
            'env-2': { resources: [{ kind: 'dir', path: workspaceDir }] },
          },
        },
      }),
      'utf8',
    )

    const sDir = join(dshPaths.sessionsDir, 'bucket', 'v04-sess')
    await mkdir(sDir, { recursive: true })
    const sLog = join(sDir, 'session.jsonl')
    await writeFile(sLog, '{"type":"header"}\n', 'utf8')

    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'v04-sess',
        {
          snapshot: {
            header: { id: 'v04-sess', createdAt: 1700000000000, cwd: workspaceDir },
            revision: 'rev-v04',
            location: { kind: 'jsonl', path: sLog },
          },
          events: [{ type: 'session/title', data: { title: 'DSH 0.4 Session' } }],
        },
      ],
    ])

    const wsFirst = {
      id: 'ws-other',
      title: 'Other Workspace',
      defaultEnvironmentId: 'env-1',
      sessionIds: [] as string[],
    }
    const wsOwner = {
      id: 'ws-owner',
      title: 'Owner Workspace',
      defaultEnvironmentId: 'env-2',
      sessionIds: ['v04-sess'],
    }

    const inspector = new SessionInspector(
      {
        sessionPersistence: makeMockPersistence(records),
        workspaceRegistry: {
          list: () => [wsFirst, wsOwner],
          environments: {
            mainDirectory(id: string) {
              if (id === 'env-1' || id === 'env-2') return workspaceDir
              throw new Error(`Unknown env ${id}`)
            },
          },
          resolveBySession(id: string) {
            return id === 'v04-sess' ? wsOwner : undefined
          },
        },
      },
      dshPaths,
    )

    const result = await inspector.inspect('v04-sess')
    expect(result?.workspace?.workspaceId).toBe('ws-owner')
    expect(result?.workspace?.workspaceTitle).toBe('Owner Workspace')
    expect(result?.workspace?.isDefaultWorkspace).toBe(true)
    expect(result?.workspace?.exists).toBe(true)
  })

  it('falls back to workspace.json tables.environments and ignores unresolvable workspaces without throwing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-v04-fallback-'))
    tempRoots.push(root)

    const dshPaths = resolveDshPaths(join(root, '.dsh'))
    const workspaceDir = join(root, 'disk-env-dir')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(dshPaths.storagesDir, { recursive: true })
    await writeFile(
      join(dshPaths.storagesDir, 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 3 },
        global: { defaultWorkspaceId: 'ws-disk' },
        tables: {
          environments: {
            'env-disk': { resources: [{ kind: 'dir', path: workspaceDir }] },
          },
        },
      }),
      'utf8',
    )

    const sDir = join(dshPaths.sessionsDir, 'bucket', 'v04-fb')
    await mkdir(sDir, { recursive: true })
    const sLog = join(sDir, 'session.jsonl')
    await writeFile(sLog, '{"type":"header"}\n', 'utf8')

    const records = new Map<string, { snapshot: MinimalSessionSnapshot; events: MinimalSessionEvent[] }>([
      [
        'v04-fb',
        {
          snapshot: {
            header: { id: 'v04-fb', createdAt: 1700000000000, cwd: workspaceDir },
            revision: 'rev-fb',
            location: { kind: 'jsonl', path: sLog },
          },
          events: [{ type: 'session/title', data: { title: 'Disk Fallback' } }],
        },
      ],
    ])

    const inspector = new SessionInspector(
      {
        sessionPersistence: makeMockPersistence(records),
        workspaceRegistry: {
          // First workspace has neither `path` nor a resolvable environment; must not throw.
          list: () => [
            { id: 'ws-broken', title: 'Broken', sessionIds: [] },
            { id: 'ws-disk', title: 'Disk Env WS', defaultEnvironmentId: 'env-disk', sessionIds: ['v04-fb'] },
          ],
        },
      },
      dshPaths,
    )

    const result = await inspector.inspect('v04-fb')
    expect(result?.workspace?.workspaceId).toBe('ws-disk')
    expect(result?.workspace?.workspaceTitle).toBe('Disk Env WS')
    expect(result?.workspace?.isDefaultWorkspace).toBe(true)
    expect(result?.workspace?.exists).toBe(true)
  })
})
