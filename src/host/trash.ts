import { spawn } from 'node:child_process'
import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { scheduler } from 'node:timers/promises'
import type { DeletionMode } from '../shared/types.ts'

export interface PathSizeEstimate {
  readonly sizeBytes: number
  readonly truncated: boolean
}

const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'])

/**
 * Recursively estimate the total byte size of a file or directory.
 * Caps directory traversal at `maxEntries` to keep large workspaces snappy.
 */
export async function computePathSize(
  targetPath: string,
  maxEntries = 2000,
): Promise<PathSizeEstimate> {
  let visited = 0
  let totalBytes = 0
  let truncated = false

  async function walk(current: string): Promise<void> {
    if (visited >= maxEntries) {
      truncated = true
      return
    }
    visited += 1
    let info
    try {
      info = await lstat(current)
    } catch {
      return
    }
    if (info.isSymbolicLink() || info.isFile()) {
      totalBytes += info.size
      return
    }
    if (!info.isDirectory()) return

    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= maxEntries) {
        truncated = true
        return
      }
      if (entry.isSymbolicLink()) {
        visited += 1
        continue
      }
      if (entry.isDirectory()) {
        await walk(join(current, entry.name))
      } else if (entry.isFile()) {
        visited += 1
        try {
          const st = await lstat(join(current, entry.name))
          totalBytes += st.size
        } catch {
          // Skip transient/unreadable entry.
        }
      }
    }
  }

  await walk(targetPath)
  return { sizeBytes: totalBytes, truncated }
}

function runCommand(command: string, args: readonly string[]): Promise<void> {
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
    child.once('error', (err) => rejectPromise(err))
    child.once('close', (code) => {
      if (code === 0) {
        resolvePromise()
      } else {
        rejectPromise(new Error(stderr.trim() || `${command} exited with code ${String(code)}`))
      }
    })
  })
}

async function moveToSystemTrash(targetPath: string, isDirectory: boolean): Promise<void> {
  const abs = resolve(targetPath)
  if (process.platform === 'win32') {
    const escaped = abs.replace(/'/gu, "''")
    const method = isDirectory ? 'DeleteDirectory' : 'DeleteFile'
    const script = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
    ].join('; ')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded])
    return
  }

  if (process.platform === 'darwin') {
    const escaped = abs.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')
    await runCommand('osascript', [
      '-e',
      `tell application "Finder" to delete POSIX file "${escaped}"`,
    ])
    return
  }

  try {
    await runCommand('gio', ['trash', abs])
  } catch {
    await runCommand('trash-put', [abs])
  }
}

async function permanentDeleteWithRetry(targetPath: string): Promise<void> {
  const delays = [0, 80, 200, 500, 1000]
  let lastError: unknown
  for (const delay of delays) {
    if (delay > 0) await scheduler.wait(delay)
    try {
      await rm(targetPath, { recursive: true, force: true })
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (!code || !RETRYABLE_RM_CODES.has(code)) {
        throw error
      }
    }
  }
  throw lastError
}

/**
 * Remove a file or directory either via the OS recycle bin (`trash`) or
 * permanently (`permanent`). No-op if the path no longer exists.
 */
export async function removePath(targetPath: string, mode: DeletionMode): Promise<void> {
  let info
  try {
    info = await lstat(targetPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') return
    throw error
  }

  if (mode === 'permanent') {
    await permanentDeleteWithRetry(targetPath)
    return
  }

  const delays = [0, 120, 350]
  let lastError: unknown
  for (const delay of delays) {
    if (delay > 0) await scheduler.wait(delay)
    try {
      await moveToSystemTrash(targetPath, info.isDirectory())
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

/**
 * Best-effort removal of empty parent directories up to `stopAtDir`.
 */
export async function pruneEmptyParents(startDir: string, stopAtDir: string): Promise<void> {
  let current = resolve(startDir)
  const boundary = resolve(stopAtDir)
  while (current !== boundary && current.startsWith(boundary)) {
    try {
      const entries = await readdir(current)
      if (entries.length > 0) break
      await rmdir(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    } catch {
      break
    }
  }
}
