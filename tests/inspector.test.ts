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
})
