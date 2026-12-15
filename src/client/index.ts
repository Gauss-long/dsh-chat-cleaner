import { createElement, useCallback, useSyncExternalStore } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  DeleteConversationDialog,
  type DeleteDialogTarget,
} from './DeleteDialog.tsx'
import {
  CLEANER_LOCALE_DICTS,
  CLEANER_LOCALE_NS,
  createFallbackTranslator,
  type TranslateFn,
} from './locales.ts'
import { ensureCleanerStyles, removeCleanerStyles } from './styles.ts'

export const name = 'dsh-conversation-cleaner'

export const inject = ['slots', 'contextMenus', 'locale'] as const

const ICON_KEY = 'conversation-cleaner.trash'

class DialogTargetStore {
  private current: DeleteDialogTarget | null = null
  private readonly listeners = new Set<() => void>()

  getSnapshot = (): DeleteDialogTarget | null => this.current

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  set(next: DeleteDialogTarget | null): void {
    this.current = next
    for (const listener of this.listeners) listener()
  }
}

export function apply(ctx: ClientContext): void {
  ensureCleanerStyles()
  ctx.effect(() => () => {
    removeCleanerStyles()
  }, 'dsh-conversation-cleaner: cleanup styles')

  const store = new DialogTargetStore()

  // Register plugin translations in DSH locale runtime (with graceful fallback).
  const localeRuntime = ctx.locale as unknown as {
    register?(ns: string, dicts: Record<string, Record<string, string>>): () => void
    bind?(ns: string): TranslateFn
    getSnapshot?(): { active: string }
    subscribe?(fn: () => void): () => void
  }

  if (typeof localeRuntime.register === 'function') {
    ctx.effect(
      () => localeRuntime.register!(CLEANER_LOCALE_NS, CLEANER_LOCALE_DICTS),
      'dsh-conversation-cleaner: register locale',
    )
  }

  const boundTranslate = typeof localeRuntime.bind === 'function'
    ? localeRuntime.bind(CLEANER_LOCALE_NS)
    : undefined

  const translate: TranslateFn = (key, params) => {
    if (boundTranslate) {
      const value = boundTranslate(key, params)
      if (value !== key) return value
    }
    const active = localeRuntime.getSnapshot?.().active ?? 'en'
    return createFallbackTranslator(active)(key, params)
  }

  const slotsRuntime = (ctx as unknown as {
    slots: {
      inject(target: string, provider: () => unknown): void
      register(def: Record<string, unknown>, component: unknown): unknown
    }
  }).slots

  // Register trash icon for the native context menu.
  slotsRuntime.inject('contextMenu.icon', () =>
    slotsRuntime.register({ name: 'contextMenu.icon', key: ICON_KEY }, IconTrashOutlineRegular),
  )

  // Add "Delete Conversation..." right below "Archive Conversation" (order 600).
  ctx.effect(
    () => ctx.contextMenus.register({
      id: 'conversation-cleaner.delete',
      target: 'session',
      order: 700,
      observe: () => [ctx.locale],
      resolve: (target) => [{
        id: 'delete',
        label: translate('menu.delete'),
        icon: { key: ICON_KEY },
        danger: true,
        afterContent: true,
        run: () => {
          store.set({
            sessionId: String(target.sessionId),
            displayTitle: target.displayTitle,
          })
        },
      }],
    }),
    'dsh-conversation-cleaner: session context menu',
  )

  const DeleteDialogOverlay = () => {
    const target = useSyncExternalStore(store.subscribe, store.getSnapshot)
    // Subscribe to locale changes so the dialog updates live if language switches while open.
    useSyncExternalStore(
      (fn) => (typeof localeRuntime.subscribe === 'function' ? localeRuntime.subscribe(fn) : () => {}),
      () => localeRuntime.getSnapshot?.().active ?? 'en',
    )

    const handleClose = useCallback(() => {
      store.set(null)
    }, [])

    const handleNotify = useCallback((message: string, success: boolean) => {
      ctx.contextMenus.notify(message, success)
    }, [])

    return createElement(DeleteConversationDialog, {
      target,
      t: translate,
      onClose: handleClose,
      onNotify: handleNotify,
    })
  }

  slotsRuntime.inject('shell.overlay', () =>
    slotsRuntime.register(
      {
        name: 'shell.overlay',
        id: 'conversation-cleaner.delete-dialog',
      },
      DeleteDialogOverlay,
    ),
  )
}
