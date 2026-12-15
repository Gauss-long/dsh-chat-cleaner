import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

describe('build artifacts', () => {
  it('emits valid DSH client module loader wrapper and registers native slots', async () => {
    const clientPath = resolve('lib/client.js')
    expect(existsSync(clientPath)).toBe(true)
    expect(existsSync(resolve('lib/client.cjs'))).toBe(false)
    expect(existsSync(resolve('lib/types/index.d.ts'))).toBe(true)

    const code = await readFile(clientPath, 'utf8')
    expect(code).toContain('window.__ModuleLoader__.load')
    expect(code).toContain('id: "dsh-conversation-cleaner"')

    let loadedSpec: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(spec: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            loadedSpec = spec
          },
        },
      },
    }

    vm.runInNewContext(code, sandbox)
    expect(loadedSpec?.id).toBe('dsh-conversation-cleaner')

    const mockExports = loadedSpec!.factory((modId: string) => {
      if (modId === 'react') {
        return {
          createElement: () => null,
          useCallback: (fn: unknown) => fn,
          useEffect: () => {},
          useMemo: (fn: () => unknown) => fn(),
          useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
          useSyncExternalStore: (_s: unknown, g: () => unknown) => g(),
        }
      }
      if (modId === 'react/jsx-runtime') {
        return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
      }
      if (modId === '@deepseek-ai/dsh-client-ui-primitives/client') {
        return {
          Button: () => null,
          Checkbox: () => null,
          Modal: () => null,
          IconTrashOutlineRegular: () => null,
        }
      }
      return {}
    })

    expect(mockExports['name']).toBe('dsh-conversation-cleaner')
    expect(mockExports['inject']).toEqual(['slots', 'contextMenus', 'locale'])
    expect(typeof mockExports['apply']).toBe('function')

    const slotInjections: Array<{ target: string; registered: unknown }> = []
    const registeredMenus: Array<{
      id: string
      target: string
      order: number
      resolve: (target: { sessionId: string; displayTitle: string }) => Array<Record<string, unknown>>
    }> = []

    const mockCtx = {
      effect(cb: () => unknown) {
        return cb()
      },
      locale: {
        register: () => () => {},
        bind: () => (key: string) => (key === 'menu.delete' ? '彻底删除会话...' : key),
        getSnapshot: () => ({ active: 'zh' }),
        subscribe: () => () => {},
      },
      slots: {
        inject(target: string, provider: () => unknown) {
          slotInjections.push({ target, registered: provider() })
        },
        register(def: Record<string, unknown>, component: unknown) {
          return { def, component }
        },
      },
      contextMenus: {
        register(contrib: (typeof registeredMenus)[number]) {
          registeredMenus.push(contrib)
          return () => {}
        },
        notify: () => {},
      },
    }

    ;(mockExports['apply'] as (ctx: unknown) => void)(mockCtx)

    expect(slotInjections.map(s => s.target)).toEqual(['contextMenu.icon', 'shell.overlay'])
    expect((slotInjections[0]?.registered as { def: Record<string, unknown> }).def).toEqual({
      name: 'contextMenu.icon',
      key: 'conversation-cleaner.trash',
    })
    expect((slotInjections[1]?.registered as { def: Record<string, unknown> }).def).toEqual({
      name: 'shell.overlay',
      id: 'conversation-cleaner.delete-dialog',
    })

    expect(registeredMenus).toHaveLength(1)
    const menu = registeredMenus[0]!
    expect(menu.id).toBe('conversation-cleaner.delete')
    expect(menu.target).toBe('session')
    expect(menu.order).toBe(700)

    const resolvedItems = menu.resolve({ sessionId: 'sess-demo', displayTitle: 'Demo Chat' })
    expect(resolvedItems).toHaveLength(1)
    expect(resolvedItems[0]).toMatchObject({
      id: 'delete',
      label: '彻底删除会话...',
      icon: { key: 'conversation-cleaner.trash' },
      danger: true,
      afterContent: true,
    })
  })

  it('exports valid DSH host plugin entry', async () => {
    const hostMod = (await import(pathToFileURL(resolve('lib/index.js')).href)) as {
      name: unknown
      inject: unknown
      apply: unknown
    }
    expect(hostMod.name).toBe('dsh-conversation-cleaner')
    expect(hostMod.inject).toEqual([
      'webServer',
      'sessions',
      'connection',
      'sessionPersistence',
      'workspaceRegistry',
    ])
    expect(typeof hostMod.apply).toBe('function')
  })
})
