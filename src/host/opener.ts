import { spawn } from 'node:child_process'
import { copyFile, lstat, mkdir, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'

const EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.vbs',
  '.vbe',
  '.wsf',
  '.wsh',
  '.scr',
  '.pif',
  '.lnk',
  '.reg',
  '.sh',
  '.command',
])

export function isExecutableExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  return ext !== '' && EXECUTABLE_EXTENSIONS.has(ext)
}

export function detectExtensionFromMagicBytes(buf: Uint8Array): string {
  if (buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
    return '.png'
  }
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return '.jpg'
  }
  if (buf.length >= 6) {
    const header6 = Buffer.from(buf.subarray(0, 6)).toString('ascii')
    if (header6 === 'GIF87a' || header6 === 'GIF89a') return '.gif'
  }
  if (buf.length >= 12) {
    const riff = Buffer.from(buf.subarray(0, 4)).toString('ascii')
    const webp = Buffer.from(buf.subarray(8, 12)).toString('ascii')
    if (riff === 'RIFF' && webp === 'WEBP') return '.webp'
  }
  if (buf.length >= 4 && Buffer.from(buf.subarray(0, 4)).toString('ascii') === '%PDF') {
    return '.pdf'
  }
  return ''
}

async function readHeadBytes(filePath: string, length = 16): Promise<Buffer> {
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/**
 * Prepare a readable OS preview file when a DSH content-addressed attachment
 * object has no extension on disk (e.g. `~/.dsh/attachments/v1/objects/<2hex>/<sha256>`).
 */
export async function resolvePreviewTarget(
  targetPath: string,
  displayName?: string,
  previewRoot = join(tmpdir(), 'dsh-conversation-cleaner-preview'),
): Promise<string> {
  const abs = resolve(targetPath)
  const st = await lstat(abs)
  if (!st.isFile() || extname(abs) !== '') return abs

  let ext = displayName ? extname(displayName).toLowerCase() : ''
  if (!ext || isExecutableExtension(displayName ?? '')) {
    const head = await readHeadBytes(abs)
    ext = detectExtensionFromMagicBytes(head)
  }
  if (!ext) return abs

  await mkdir(previewRoot, { recursive: true })
  const safeBase = (displayName ? basename(displayName, extname(displayName)) : basename(abs))
    .replace(/[^a-zA-Z0-9._-]/gu, '_')
    .slice(0, 48) || basename(abs).slice(0, 16)
  const previewPath = join(previewRoot, `${safeBase}-${basename(abs).slice(0, 10)}${ext}`)
  await copyFile(abs, previewPath)
  return previewPath
}

function runDetached(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', rejectPromise)
    child.once('close', (code) => {
      if (code === 0) resolvePromise()
      else rejectPromise(new Error(stderr.trim() || `${command} exited with code ${String(code)}`))
    })
  })
}

export interface OpenPathResult {
  readonly opened: true
  readonly revealed: boolean
}

/**
 * Open a server-authorized file or folder in the OS default viewer / Explorer.
 * Executable files are always revealed in the file manager rather than launched.
 */
export async function openAuthorizedPath(
  targetPath: string,
  options?: { readonly displayName?: string; readonly reveal?: boolean },
): Promise<OpenPathResult> {
  const abs = resolve(targetPath)
  const st = await lstat(abs)
  const isDir = st.isDirectory()
  const mustReveal = options?.reveal === true || (!isDir && isExecutableExtension(abs))

  if (mustReveal) {
    if (process.platform === 'win32') {
      const escaped = abs.replace(/"/gu, '""')
      await runDetached('explorer.exe', [`/select,"${escaped}"`])
      return { opened: true, revealed: true }
    }
    if (process.platform === 'darwin') {
      await runDetached('open', ['-R', abs])
      return { opened: true, revealed: true }
    }
    await runDetached('xdg-open', [isDir ? abs : dirname(abs)])
    return { opened: true, revealed: true }
  }

  const openTarget = isDir ? abs : await resolvePreviewTarget(abs, options?.displayName)

  if (process.platform === 'win32') {
    const escaped = openTarget.replace(/'/gu, "''")
    const script = `Start-Process -FilePath '${escaped}'`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    await runDetached('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded])
    return { opened: true, revealed: false }
  }

  if (process.platform === 'darwin') {
    await runDetached('open', [openTarget])
    return { opened: true, revealed: false }
  }

  await runDetached('xdg-open', [openTarget])
  return { opened: true, revealed: false }
}
