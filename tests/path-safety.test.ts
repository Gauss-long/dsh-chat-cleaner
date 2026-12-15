import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveDshPaths } from '../src/host/dsh-paths.ts'
import { isProtectedSystemPath } from '../src/host/path-safety.ts'

describe('isProtectedSystemPath', () => {
  const dshPaths = resolveDshPaths(join(homedir(), '.dsh-test-home'))

  it('rejects empty, relative, and root paths', () => {
    expect(isProtectedSystemPath('', dshPaths)).toBe(true)
    expect(isProtectedSystemPath('relative/dir', dshPaths)).toBe(true)
    if (process.platform === 'win32') {
      expect(isProtectedSystemPath('C:\\', dshPaths)).toBe(true)
      expect(isProtectedSystemPath('C:\\Windows\\System32', dshPaths)).toBe(true)
      expect(isProtectedSystemPath('C:\\Program Files', dshPaths)).toBe(true)
    } else {
      expect(isProtectedSystemPath('/', dshPaths)).toBe(true)
      expect(isProtectedSystemPath('/usr', dshPaths)).toBe(true)
    }
  })

  it('rejects home directory and DSH structural roots', () => {
    expect(isProtectedSystemPath(homedir(), dshPaths)).toBe(true)
    expect(isProtectedSystemPath(join(homedir(), 'Documents'), dshPaths)).toBe(true)
    expect(isProtectedSystemPath(dshPaths.dshHome, dshPaths)).toBe(true)
    expect(isProtectedSystemPath(dshPaths.sessionsDir, dshPaths)).toBe(true)
    expect(isProtectedSystemPath(dshPaths.attachmentsRoot, dshPaths)).toBe(true)
    expect(isProtectedSystemPath(join(dshPaths.sessionsDir, '--bucket--'), dshPaths)).toBe(true)
  })

  it('allows individual session directory and normal project files', () => {
    const sessionDir = join(dshPaths.sessionsDir, '--bucket--', 'session-123')
    const projectFile = join(homedir(), 'Documents', 'my-project', 'output.txt')
    expect(isProtectedSystemPath(sessionDir, dshPaths)).toBe(false)
    expect(isProtectedSystemPath(projectFile, dshPaths)).toBe(false)
  })
})
