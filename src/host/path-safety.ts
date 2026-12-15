import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, parse, resolve } from 'node:path'
import type { DshPaths } from './dsh-paths.ts'

/** Normalize a path for cross-platform case-insensitive comparison on Windows. */
export function comparablePath(targetPath: string): string {
  const normalized = normalize(resolve(targetPath)).replace(/[\\/]+$/u, '')
  if (normalized === '') return parse(resolve(targetPath)).root
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Check whether `childPath` is strictly inside or equal to `parentPath`. */
export function isSubPathOrEqual(parentPath: string, childPath: string): boolean {
  const parent = comparablePath(parentPath)
  const child = comparablePath(childPath)
  if (parent === child) return true
  const sep = process.platform === 'win32' ? '\\' : '/'
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return child.startsWith(prefix)
}

/**
 * Guardrail preventing catastrophic deletion of OS roots, home directories,
 * or top-level DSH system directories.
 */
export function isProtectedSystemPath(targetPath: string, dshPaths: DshPaths): boolean {
  if (!targetPath || targetPath.includes('\0') || !isAbsolute(targetPath)) {
    return true
  }

  const resolved = resolve(targetPath)
  const cmp = comparablePath(resolved)
  const root = comparablePath(parse(resolved).root)
  if (cmp === root) return true

  const userHome = homedir()
  const protectedExact = new Set<string>([
    comparablePath(userHome),
    comparablePath(join(userHome, 'Documents')),
    comparablePath(join(userHome, 'Desktop')),
    comparablePath(join(userHome, 'Downloads')),
    comparablePath(dshPaths.dshHome),
    comparablePath(dshPaths.sessionsDir),
    comparablePath(dshPaths.storagesDir),
    comparablePath(dshPaths.projCacheSessionsDir),
    comparablePath(dshPaths.attachmentsRoot),
    comparablePath(join(dshPaths.dshHome, 'attachments')),
    comparablePath(join(dshPaths.dshHome, 'profiles')),
    comparablePath(join(dshPaths.dshHome, 'dsh-runtimes')),
    comparablePath(join(dshPaths.dshHome, 'skills')),
    comparablePath(join(dshPaths.dshHome, 'cache')),
    comparablePath(dshPaths.cleanerStateDir),
  ])

  if (process.platform === 'win32') {
    const systemDrive = process.env['SystemDrive'] ?? 'C:'
    const winDir = process.env['SystemRoot'] ?? `${systemDrive}\\Windows`
    const progFiles = process.env['ProgramFiles'] ?? `${systemDrive}\\Program Files`
    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? `${systemDrive}\\Program Files (x86)`
    const appData = process.env['APPDATA']
    const localAppData = process.env['LOCALAPPDATA']
    for (const sysPath of [
      `${systemDrive}\\`,
      `${systemDrive}\\Users`,
      winDir,
      progFiles,
      progFilesX86,
      appData,
      localAppData,
    ]) {
      if (sysPath) protectedExact.add(comparablePath(sysPath))
    }
    if (isSubPathOrEqual(winDir, resolved)) return true
  } else {
    for (const posixSys of ['/bin', '/sbin', '/usr', '/etc', '/var', '/System', '/Library', '/Applications', '/Users', '/home']) {
      protectedExact.add(comparablePath(posixSys))
    }
  }

  if (protectedExact.has(cmp)) return true

  // Also protect immediate parent directory of a protected root when the target
  // is an ancestor of DSH_HOME itself.
  if (isSubPathOrEqual(resolved, dshPaths.dshHome) && cmp !== comparablePath(dshPaths.dshHome)) {
    return true
  }

  // Never allow deleting a session parent bucket directly (e.g. ~/.dsh/sessions/<workspace-hash>).
  if (comparablePath(dirname(resolved)) === comparablePath(dshPaths.sessionsDir)) {
    return true
  }

  return false
}
