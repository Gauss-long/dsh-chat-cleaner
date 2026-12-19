import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { scheduler } from 'node:timers/promises'
import type { DeletionMode } from '../shared/types.ts'

export interface PathSizeEstimate {
  readonly sizeBytes: number
  readonly truncated: boolean
}

export interface BatchRemoveResult {
  readonly path: string
  readonly ok: boolean
  readonly error?: string
}

export interface TrashBatchItem {
  readonly path: string
  readonly isDir: boolean
}

export interface TrashBatchItemResult {
  readonly ok: boolean
  readonly error?: string
}

export interface TrashBatchResponse {
  readonly id: number
  readonly results: TrashBatchItemResult[]
}

const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'])
const WORKER_READY_MARKER = 'DSH_TRASH_READY'
const WORKER_RES_PREFIX = 'RES:'
const WORKER_STARTUP_TIMEOUT_MS = 15_000
const WORKER_IDLE_TIMEOUT_MS = 180_000

const WIN_TRASH_WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$utf8 = [System.Text.UTF8Encoding]::new($false)',
  `[Console]::Out.WriteLine('${WORKER_READY_MARKER}')`,
  '[Console]::Out.Flush()',
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
  '  $reqJson = $utf8.GetString([Convert]::FromBase64String($line))',
  '  $req = ConvertFrom-Json $reqJson',
  '  $results = [System.Collections.ArrayList]::new()',
  '  foreach ($item in $req.items) {',
  '    $p = [string]$item.path',
  '    $isDir = [bool]$item.isDir',
  '    try {',
  '      if ($isDir) {',
  '        if ([System.IO.Directory]::Exists($p)) {',
  "          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  '        }',
  '      } else {',
  '        if ([System.IO.File]::Exists($p)) {',
  "          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  '        }',
  '      }',
  '      [void]$results.Add(@{ ok = $true })',
  '    } catch {',
  '      $msg = if ($_.Exception -and $_.Exception.Message) { $_.Exception.Message } else { [string]$_ }',
  '      [void]$results.Add(@{ ok = $false; error = $msg })',
  '    }',
  '  }',
  '  $respObj = @{ id = $req.id; results = $results }',
  '  $respJson = ConvertTo-Json $respObj -Depth 4 -Compress',
  '  $respB64 = [Convert]::ToBase64String($utf8.GetBytes($respJson))',
  `  [Console]::Out.WriteLine("${WORKER_RES_PREFIX}$respB64")`,
  '  [Console]::Out.Flush()',
  '}',
].join('\n')

/** Encode a trash batch request as a single ASCII base64 UTF-8 JSON line. */
export function encodeTrashBatchRequest(id: number, items: readonly TrashBatchItem[]): string {
  const payload = JSON.stringify({
    id,
    items: items.map(item => ({ path: item.path, isDir: item.isDir })),
  })
  return Buffer.from(payload, 'utf8').toString('base64')
}

/** Decode a `RES:<base64>` response line from the Windows trash worker. */
export function decodeTrashBatchResponse(line: string): TrashBatchResponse {
  const trimmed = line.trim()
  const b64 = trimmed.startsWith(WORKER_RES_PREFIX) ? trimmed.slice(WORKER_RES_PREFIX.length) : trimmed
  const json = Buffer.from(b64, 'base64').toString('utf8')
  const parsed = JSON.parse(json) as { id?: unknown; results?: unknown }
  const id = typeof parsed.id === 'number' ? parsed.id : -1
  // PowerShell 5.1 ConvertTo-Json may collapse a 1-element array into a plain object.
  const rawResults = Array.isArray(parsed.results)
    ? parsed.results
    : parsed.results !== null && parsed.results !== undefined
      ? [parsed.results]
      : []
  const results: TrashBatchItemResult[] = rawResults.map((entry) => {
    if (entry && typeof entry === 'object') {
      const obj = entry as { ok?: unknown; error?: unknown }
      const ok = obj.ok === true
      const error = typeof obj.error === 'string' && obj.error.length > 0 ? obj.error : undefined
      return error !== undefined ? { ok, error } : { ok }
    }
    return { ok: false, error: 'Malformed trash worker response item' }
  })
  return { id, results }
}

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

interface PendingWorkerRequest {
  readonly id: number
  readonly resolve: (resp: TrashBatchResponse) => void
  readonly reject: (err: Error) => void
}

interface WinTrashWorker {
  readonly child: ChildProcessWithoutNullStreams
  readonly ready: Promise<void>
  alive: boolean
  activeRequests: number
  idleTimer: ReturnType<typeof setTimeout> | undefined
  pending: PendingWorkerRequest | undefined
  queue: Promise<void>
}

let activeWorker: WinTrashWorker | undefined
let nextWorkerReqId = 1

function clearWorkerIdleTimer(worker: WinTrashWorker): void {
  if (worker.idleTimer !== undefined) {
    clearTimeout(worker.idleTimer)
    worker.idleTimer = undefined
  }
}

function scheduleWorkerIdle(worker: WinTrashWorker): void {
  clearWorkerIdleTimer(worker)
  if (!worker.alive || worker.activeRequests > 0) return
  worker.child.unref()
  worker.idleTimer = setTimeout(() => {
    if (activeWorker === worker && worker.activeRequests === 0) {
      disposeTrashWorker()
    }
  }, WORKER_IDLE_TIMEOUT_MS)
  worker.idleTimer.unref?.()
}

function terminateWorker(worker: WinTrashWorker, reason: Error): void {
  if (!worker.alive) return
  worker.alive = false
  clearWorkerIdleTimer(worker)
  if (activeWorker === worker) {
    activeWorker = undefined
  }
  if (worker.pending) {
    const req = worker.pending
    worker.pending = undefined
    req.reject(reason)
  }
  try {
    worker.child.stdin.end()
  } catch {
    // Ignore close errors.
  }
  try {
    worker.child.kill()
  } catch {
    // Ignore kill errors.
  }
}

function getOrStartWinTrashWorker(): WinTrashWorker {
  if (activeWorker && activeWorker.alive) {
    return activeWorker
  }

  const encoded = Buffer.from(WIN_TRASH_WORKER_SCRIPT, 'utf16le').toString('base64')
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )

  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void
  let readySettled = false
  const ready = new Promise<void>((res, rej) => {
    resolveReady = () => {
      if (!readySettled) {
        readySettled = true
        res()
      }
    }
    rejectReady = (err) => {
      if (!readySettled) {
        readySettled = true
        rej(err)
      }
    }
  })

  const worker: WinTrashWorker = {
    child,
    ready,
    alive: true,
    activeRequests: 0,
    idleTimer: undefined,
    pending: undefined,
    queue: Promise.resolve(),
  }
  activeWorker = worker

  const startupTimer = setTimeout(() => {
    const err = new Error('Timed out starting Windows Recycle Bin worker')
    rejectReady(err)
    terminateWorker(worker, err)
  }, WORKER_STARTUP_TIMEOUT_MS)
  startupTimer.unref?.()

  let stdoutBuf = ''
  let stderrBuf = ''

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrBuf += chunk
    if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096)
  })

  const handleLine = (rawLine: string): void => {
    const line = rawLine.trim()
    if (!line) return
    if (line === WORKER_READY_MARKER) {
      clearTimeout(startupTimer)
      resolveReady()
      scheduleWorkerIdle(worker)
      return
    }
    if (line.startsWith(WORKER_RES_PREFIX) && worker.pending) {
      const req = worker.pending
      worker.pending = undefined
      try {
        const resp = decodeTrashBatchResponse(line)
        if (resp.id !== req.id) {
          req.reject(new Error(`Trash worker response id mismatch: expected ${req.id}, got ${resp.id}`))
          return
        }
        req.resolve(resp)
      } catch (err) {
        req.reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }

  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk
    let idx = stdoutBuf.indexOf('\n')
    while (idx !== -1) {
      const line = stdoutBuf.slice(0, idx)
      stdoutBuf = stdoutBuf.slice(idx + 1)
      handleLine(line)
      idx = stdoutBuf.indexOf('\n')
    }
  })

  child.once('error', (err) => {
    clearTimeout(startupTimer)
    rejectReady(err)
    terminateWorker(worker, err)
  })

  child.once('close', (code) => {
    clearTimeout(startupTimer)
    const detail = stderrBuf.trim()
    const err = new Error(detail || `Windows Recycle Bin worker exited with code ${String(code)}`)
    rejectReady(err)
    terminateWorker(worker, err)
  })

  return worker
}

/**
 * Lazily pre-warm the persistent Windows Recycle Bin worker so that when the
 * user clicks Delete, PowerShell and Microsoft.VisualBasic are already loaded.
 * No-op on non-Windows platforms.
 */
export function warmTrashWorker(): void {
  if (process.platform !== 'win32') return
  try {
    const worker = getOrStartWinTrashWorker()
    if (worker.activeRequests === 0) {
      worker.child.unref()
    }
    // Swallow startup rejections during speculative pre-warm; real deletes handle/fallback.
    worker.ready.catch(() => {})
  } catch {
    // Ignore speculative pre-warm failures.
  }
}

/**
 * Dispose the persistent Windows Recycle Bin worker if running.
 */
export function disposeTrashWorker(): void {
  const worker = activeWorker
  if (!worker) return
  terminateWorker(worker, new Error('Trash worker disposed'))
}

export async function runWinTrashBatchViaWorker(items: readonly TrashBatchItem[]): Promise<TrashBatchItemResult[]> {
  const worker = getOrStartWinTrashWorker()
  worker.activeRequests += 1
  clearWorkerIdleTimer(worker)
  worker.child.ref()

  const exec = async (): Promise<TrashBatchItemResult[]> => {
    await worker.ready
    if (!worker.alive) {
      throw new Error('Windows Recycle Bin worker is no longer running')
    }
    const id = nextWorkerReqId++
    const encodedLine = encodeTrashBatchRequest(id, items)
    return await new Promise<TrashBatchItemResult[]>((resolvePromise, rejectPromise) => {
      worker.pending = {
        id,
        resolve: (resp) => {
          if (resp.results.length !== items.length) {
            rejectPromise(new Error(`Trash worker result count mismatch: expected ${items.length}, got ${resp.results.length}`))
            return
          }
          resolvePromise(resp.results)
        },
        reject: rejectPromise,
      }
      worker.child.stdin.write(`${encodedLine}\n`, (err) => {
        if (err && worker.pending?.id === id) {
          worker.pending = undefined
          rejectPromise(err)
        }
      })
    })
  }

  let taskPromise!: Promise<TrashBatchItemResult[]>
  worker.queue = worker.queue.then(
    () => {
      taskPromise = exec()
      return taskPromise.then(() => {}, () => {})
    },
    () => {
      taskPromise = exec()
      return taskPromise.then(() => {}, () => {})
    },
  )

  try {
    await worker.queue
    return await taskPromise
  } finally {
    worker.activeRequests = Math.max(0, worker.activeRequests - 1)
    if (worker.activeRequests === 0) {
      scheduleWorkerIdle(worker)
    }
  }
}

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

    const filePaths: string[] = []
    const dirPaths: string[] = []

    for (const entry of entries) {
      if (visited >= maxEntries) {
        truncated = true
        break
      }
      if (entry.isSymbolicLink()) {
        visited += 1
        continue
      }
      if (entry.isDirectory()) {
        dirPaths.push(join(current, entry.name))
      } else if (entry.isFile()) {
        visited += 1
        filePaths.push(join(current, entry.name))
      }
    }

    if (filePaths.length > 0) {
      const sizes = await mapWithConcurrency(filePaths, 16, async (fp) => {
        try {
          const st = await lstat(fp)
          return st.size
        } catch {
          return 0
        }
      })
      for (const size of sizes) {
        totalBytes += size
      }
    }

    for (const dirPath of dirPaths) {
      if (visited >= maxEntries) {
        truncated = true
        return
      }
      await walk(dirPath)
    }
  }

  await walk(targetPath)
  return { sizeBytes: totalBytes, truncated }
}

function runCommand(command: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', (err) => rejectPromise(err))
    child.once('close', (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr })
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
    await runCommand('osascript', [
      '-e', 'on run argv',
      '-e', '  tell application "Finder" to delete POSIX file (item 1 of argv)',
      '-e', 'end run',
      '--',
      abs,
    ])
    return
  }

  try {
    await runCommand('gio', ['trash', abs])
  } catch {
    await runCommand('trash-put', [abs])
  }
}

async function moveBatchToSystemTrash(
  items: readonly TrashBatchItem[],
  allowFallback: boolean,
): Promise<TrashBatchItemResult[]> {
  if (items.length === 0) return []

  if (process.platform === 'win32') {
    try {
      return await runWinTrashBatchViaWorker(items)
    } catch (workerError) {
      if (!allowFallback) {
        const msg = workerError instanceof Error ? workerError.message : String(workerError)
        return items.map(() => ({ ok: false, error: msg }))
      }
      return await mapWithConcurrency(items, 4, async (item) => {
        try {
          await moveToSystemTrash(item.path, item.isDir)
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      })
    }
  }

  if (process.platform === 'darwin') {
    const scriptLines = [
      'on run argv',
      '  set out to ""',
      '  repeat with p in argv',
      '    try',
      '      tell application "Finder" to delete POSIX file (p as text)',
      '      set out to out & "OK" & linefeed',
      '    on error errMsg',
      '      set out to out & "ERR:" & errMsg & linefeed',
      '    end try',
      '  end repeat',
      '  return out',
      'end run',
    ].join('\n')
    try {
      const { stdout } = await runCommand('osascript', ['-e', scriptLines, '--', ...items.map(i => i.path)])
      const lines = stdout.split(/\r?\n/u).filter(line => line.length > 0)
      if (lines.length === items.length) {
        return lines.map((line) => {
          if (line === 'OK') return { ok: true }
          const err = line.startsWith('ERR:') ? line.slice(4).trim() : line
          return { ok: false, error: err || 'Finder delete failed' }
        })
      }
    } catch (error) {
      if (!allowFallback) {
        const msg = error instanceof Error ? error.message : String(error)
        return items.map(() => ({ ok: false, error: msg }))
      }
    }
    return await mapWithConcurrency(items, 2, async (item) => {
      try {
        await moveToSystemTrash(item.path, item.isDir)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
  }

  // Linux: batch via `gio trash` (fallback `trash-put`); on failure fall back to per-item calls.
  const absPaths = items.map(i => i.path)
  try {
    await runCommand('gio', ['trash', ...absPaths])
    return items.map(() => ({ ok: true }))
  } catch {
    try {
      await runCommand('trash-put', absPaths)
      return items.map(() => ({ ok: true }))
    } catch (batchError) {
      if (!allowFallback) {
        const msg = batchError instanceof Error ? batchError.message : String(batchError)
        return items.map(() => ({ ok: false, error: msg }))
      }
      return await mapWithConcurrency(items, 4, async (item) => {
        try {
          await moveToSystemTrash(item.path, item.isDir)
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      })
    }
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
 * Remove multiple files or directories in a single optimized batch, preserving
 * input order in the returned per-item results. Non-existent paths (`ENOENT`)
 * are reported as `{ ok: true }`.
 */
export async function removePaths(
  targetPaths: readonly string[],
  mode: DeletionMode,
): Promise<BatchRemoveResult[]> {
  if (targetPaths.length === 0) return []

  if (mode === 'permanent') {
    return await mapWithConcurrency(targetPaths, 8, async (targetPath) => {
      try {
        await permanentDeleteWithRetry(targetPath)
        return { path: targetPath, ok: true }
      } catch (error) {
        return {
          path: targetPath,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    })
  }

  const results = new Array<BatchRemoveResult>(targetPaths.length)
  const pending: Array<{ index: number; item: TrashBatchItem }> = []

  await mapWithConcurrency(targetPaths, 16, async (targetPath, index) => {
    try {
      const info = await lstat(targetPath)
      pending.push({
        index,
        item: { path: resolve(targetPath), isDir: info.isDirectory() },
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        results[index] = { path: targetPath, ok: true }
      } else {
        results[index] = {
          path: targetPath,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  })

  if (pending.length === 0) return results

  const delays = [0, 120, 350]
  let remaining = pending

  for (let attempt = 0; attempt < delays.length && remaining.length > 0; attempt += 1) {
    const delay = delays[attempt]!
    if (delay > 0) await scheduler.wait(delay)
    const isLastAttempt = attempt === delays.length - 1
    const batchResults = await moveBatchToSystemTrash(
      remaining.map(entry => entry.item),
      isLastAttempt,
    )
    const nextRemaining: Array<{ index: number; item: TrashBatchItem }> = []
    for (let i = 0; i < remaining.length; i += 1) {
      const entry = remaining[i]!
      const res = batchResults[i] ?? { ok: false, error: 'Missing trash result' }
      const originalPath = targetPaths[entry.index]!
      if (res.ok) {
        results[entry.index] = { path: originalPath, ok: true }
      } else if (isLastAttempt) {
        results[entry.index] = {
          path: originalPath,
          ok: false,
          error: res.error ?? 'Failed to move item to trash',
        }
      } else {
        nextRemaining.push(entry)
      }
    }
    remaining = nextRemaining
  }

  return results
}

/**
 * Remove a file or directory either via the OS recycle bin (`trash`) or
 * permanently (`permanent`). No-op if the path no longer exists.
 */
export async function removePath(targetPath: string, mode: DeletionMode): Promise<void> {
  const [res] = await removePaths([targetPath], mode)
  if (res && !res.ok) {
    throw new Error(res.error ?? `Failed to remove ${targetPath}`)
  }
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
