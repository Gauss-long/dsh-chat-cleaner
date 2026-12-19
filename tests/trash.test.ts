import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  computePathSize,
  decodeTrashBatchResponse,
  disposeTrashWorker,
  encodeTrashBatchRequest,
  removePaths,
  runWinTrashBatchViaWorker,
  warmTrashWorker,
} from '../src/host/trash.ts'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

afterAll(() => {
  disposeTrashWorker()
})

describe('trash batch helpers', () => {
  it('encodes and decodes UTF-8 base64 JSON requests/responses with Unicode and special characters', () => {
    const items = [
      { path: 'C:\\tmp\\测试 附件 (1)$a`b\'c.txt', isDir: false },
      { path: 'C:\\tmp\\目录 名称\\sub', isDir: true },
    ]
    const encoded = encodeTrashBatchRequest(42, items)
    // Must be pure ASCII base64 with no raw newlines or quotes.
    expect(encoded).toMatch(/^[A-Za-z0-9+/=]+$/u)

    const decodedReq = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as {
      id: number
      items: typeof items
    }
    expect(decodedReq).toEqual({ id: 42, items })

    // Single-object results (PowerShell 5.1 ConvertTo-Json quirk) normalize to an array.
    const singlePayload = Buffer.from(
      JSON.stringify({ id: 7, results: { ok: false, error: '占用中: 文件被锁定' } }),
      'utf8',
    ).toString('base64')
    const decodedSingle = decodeTrashBatchResponse(`RES:${singlePayload}`)
    expect(decodedSingle).toEqual({
      id: 7,
      results: [{ ok: false, error: '占用中: 文件被锁定' }],
    })

    const multiPayload = Buffer.from(
      JSON.stringify({ id: 8, results: [{ ok: true }, { ok: false, error: 'denied' }] }),
      'utf8',
    ).toString('base64')
    expect(decodeTrashBatchResponse(`RES:${multiPayload}`)).toEqual({
      id: 8,
      results: [{ ok: true }, { ok: false, error: 'denied' }],
    })
  })

  it('removes multiple files and directories in permanent mode while preserving input order and tolerating ENOENT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-trash-perm-'))
    tempRoots.push(root)

    const fileA = join(root, 'a.txt')
    const missing = join(root, 'does-not-exist.txt')
    const dirB = join(root, 'nested-dir')
    const nestedFile = join(dirB, 'inside.txt')
    await writeFile(fileA, 'alpha', 'utf8')
    await mkdir(dirB, { recursive: true })
    await writeFile(nestedFile, 'beta-12345', 'utf8')

    const sizeEstimate = await computePathSize(root, 100)
    expect(sizeEstimate.sizeBytes).toBe(5 + 10)
    expect(sizeEstimate.truncated).toBe(false)

    const results = await removePaths([fileA, missing, dirB], 'permanent')
    expect(results).toEqual([
      { path: fileA, ok: true },
      { path: missing, ok: true },
      { path: dirB, ok: true },
    ])
    expect(existsSync(fileA)).toBe(false)
    expect(existsSync(dirB)).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')(
    'roundtrips through the persistent Windows trash worker cleanly without polluting Recycle Bin',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-cc-trash-win-'))
      tempRoots.push(root)

      const missingUnicode = join(root, '不存在 测试 (1)$a.txt')
      const missingUnicodeDir = join(root, '不存在 目录 (2)')
      warmTrashWorker()

      // First call triggers/awaits real PowerShell worker startup and CLR load.
      const res1 = await runWinTrashBatchViaWorker([
        { path: missingUnicode, isDir: false },
        { path: missingUnicodeDir, isDir: true },
      ])
      expect(res1).toEqual([{ ok: true }, { ok: true }])

      // Second call reuses the warm worker and should be near-instant.
      const t0 = Date.now()
      const res2 = await runWinTrashBatchViaWorker([{ path: missingUnicode, isDir: false }])
      const elapsed = Date.now() - t0
      expect(res2).toEqual([{ ok: true }])
      expect(elapsed).toBeLessThan(500)

      // removePaths handles ENOENT gracefully without failing.
      const res3 = await removePaths([missingUnicode], 'trash')
      expect(res3).toEqual([{ path: missingUnicode, ok: true }])

      disposeTrashWorker()
    },
    20_000,
  )
})
