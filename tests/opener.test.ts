import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  detectExtensionFromMagicBytes,
  isExecutableExtension,
  resolvePreviewTarget,
} from '../src/host/opener.ts'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('opener helpers', () => {
  it('flags executable extensions so they are revealed instead of launched', () => {
    expect(isExecutableExtension('C:\\temp\\setup.exe')).toBe(true)
    expect(isExecutableExtension('script.ps1')).toBe(true)
    expect(isExecutableExtension('run.BAT')).toBe(true)
    expect(isExecutableExtension('deploy.sh')).toBe(true)
    expect(isExecutableExtension('report.md')).toBe(false)
    expect(isExecutableExtension('photo.jpg')).toBe(false)
    expect(isExecutableExtension('noext')).toBe(false)
  })

  it('detects common image and pdf extensions from magic bytes', () => {
    expect(detectExtensionFromMagicBytes(Uint8Array.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))).toBe('.png')
    expect(detectExtensionFromMagicBytes(Uint8Array.from([0xFF, 0xD8, 0xFF, 0xE0]))).toBe('.jpg')
    expect(detectExtensionFromMagicBytes(Buffer.from('GIF89a1234'))).toBe('.gif')
    expect(detectExtensionFromMagicBytes(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe('.webp')
    expect(detectExtensionFromMagicBytes(Buffer.from('%PDF-1.7'))).toBe('.pdf')
    expect(detectExtensionFromMagicBytes(Buffer.from('plain text'))).toBe('')
  })

  it('creates an extension-bearing preview copy for extensionless DSH attachment objects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-opener-'))
    tempRoots.push(root)

    const digestName = 'a'.repeat(64)
    const objFile = join(root, digestName)
    await writeFile(objFile, Uint8Array.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]))

    const previewRoot = join(root, 'preview')
    const resolved = await resolvePreviewTarget(objFile, 'preview.png', previewRoot)
    expect(extname(resolved)).toBe('.png')
    expect(existsSync(resolved)).toBe(true)

    const normalFile = join(root, 'notes.md')
    await writeFile(normalFile, '# Hello', 'utf8')
    expect(await resolvePreviewTarget(normalFile, 'notes.md', previewRoot)).toBe(normalFile)
  })
})
