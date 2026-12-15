import type { MouseEvent as ReactMouseEvent } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Checkbox, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AttachmentCandidate, DeletionMode, InspectSessionResponse } from '../shared/types.ts'
import { CleanerClientError, deleteSession, inspectSession, openInspectedPath } from './api.ts'
import type { TranslateFn } from './locales.ts'

export interface DeleteDialogTarget {
  readonly sessionId: string
  readonly displayTitle: string
}

export interface DeleteDialogProps {
  readonly target: DeleteDialogTarget | null
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onNotify: (message: string, success: boolean) => void
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const decimals = index === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(decimals)} ${units[index] ?? 'B'}`
}

export function DeleteConversationDialog({
  target,
  t,
  onClose,
  onNotify,
}: DeleteDialogProps) {
  if (target === null) return null
  return (
    <DeleteConversationForm
      key={target.sessionId}
      target={target}
      t={t}
      onClose={onClose}
      onNotify={onNotify}
    />
  )
}

function ItemOpenControls({
  sizeText,
  disabled,
  t,
  onOpen,
}: {
  readonly sizeText?: string
  readonly disabled: boolean
  readonly t: TranslateFn
  readonly onOpen: () => void
}) {
  return (
    <span className="dsh-cc-item-right">
      <button
        type="button"
        className="dsh-cc-open-btn"
        disabled={disabled}
        title={t('dialog.action.openTip')}
        onClick={(event) => {
          event.stopPropagation()
          onOpen()
        }}
      >
        {t('dialog.action.open')}
      </button>
      {sizeText ? <span className="dsh-cc-size">{sizeText}</span> : null}
    </span>
  )
}

function handleCtrlOpenCapture(
  event: ReactMouseEvent<HTMLElement>,
  targetPath: string,
  onOpenPath: (path: string) => void,
): void {
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    event.stopPropagation()
    onOpenPath(targetPath)
  }
}

function AttachmentDisclosureSection({
  title,
  emptyText,
  noteText,
  items,
  isOpen,
  submitting,
  selectedIds,
  t,
  onToggleOpen,
  onToggleItem,
  onSelectAll,
  onSelectExclusive,
  onClearAll,
  onOpenPath,
}: {
  readonly title: string
  readonly emptyText: string
  readonly noteText?: string
  readonly items: readonly AttachmentCandidate[]
  readonly isOpen: boolean
  readonly submitting: boolean
  readonly selectedIds: ReadonlySet<string>
  readonly t: TranslateFn
  readonly onToggleOpen: () => void
  readonly onToggleItem: (id: string, checked: boolean) => void
  readonly onSelectAll: () => void
  readonly onSelectExclusive: () => void
  readonly onClearAll: () => void
  readonly onOpenPath: (path: string) => void
}) {
  const selectedCount = items.filter(item => selectedIds.has(item.id)).length
  const sharedCount = items.filter(item => item.sharedByOtherSessions).length
  const selectedSharedCount = items.filter(item => item.sharedByOtherSessions && selectedIds.has(item.id)).length

  return (
    <div className="dsh-cc-disclosure">
      <button
        type="button"
        className="dsh-cc-disclosure-trigger"
        aria-expanded={isOpen}
        onClick={onToggleOpen}
      >
        <span className="dsh-cc-disclosure-left">
          <span className="dsh-cc-chevron" data-open={isOpen} aria-hidden="true">▶</span>
          <span className="dsh-cc-section-title">{title}</span>
        </span>
        <span className={selectedCount > 0 ? 'dsh-cc-badge dsh-cc-badge-warn' : 'dsh-cc-badge'}>
          {items.length === 0
            ? t('dialog.summary.none')
            : t('dialog.summary.selected', {
                selected: selectedCount,
                total: items.length,
              })}
        </span>
      </button>
      {isOpen ? (
        <div className="dsh-cc-disclosure-content">
          {items.length === 0 ? (
            <div className="dsh-cc-empty">{emptyText}</div>
          ) : (
            <>
              {noteText ? <div className="dsh-cc-toolbar-hint">{noteText}</div> : null}
              <div className="dsh-cc-disclosure-toolbar">
                <span className="dsh-cc-toolbar-hint">
                  {sharedCount > 0 ? t('dialog.attachments.sharedHint', { count: sharedCount }) : ''}
                </span>
                <div className="dsh-cc-link-actions">
                  {sharedCount > 0 ? (
                    <button
                      type="button"
                      className="dsh-cc-link-btn"
                      disabled={submitting}
                      onClick={onSelectExclusive}
                    >
                      {t('dialog.action.selectExclusive')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="dsh-cc-link-btn"
                    disabled={submitting}
                    onClick={onSelectAll}
                  >
                    {t('dialog.action.selectAll')}
                  </button>
                  <button
                    type="button"
                    className="dsh-cc-link-btn"
                    disabled={submitting}
                    onClick={onClearAll}
                  >
                    {t('dialog.action.clearAll')}
                  </button>
                </div>
              </div>
              {selectedSharedCount > 0 ? (
                <div className="dsh-cc-alert dsh-cc-alert-warn">
                  {t('dialog.attachments.sharedSelectedWarning', { count: selectedSharedCount })}
                </div>
              ) : null}
              <div className="dsh-cc-list">
                {items.map(att => (
                  <div
                    key={att.id}
                    className="dsh-cc-item"
                    title={t('dialog.action.openTip')}
                    onClickCapture={(event) => { handleCtrlOpenCapture(event, att.path, onOpenPath) }}
                  >
                    <div className="dsh-cc-item-top">
                      <Checkbox
                        checked={selectedIds.has(att.id)}
                        disabled={submitting}
                        className="dsh-cc-item-check"
                        onChange={(checked) => { onToggleItem(att.id, checked) }}
                        label={att.name}
                      />
                      <ItemOpenControls
                        sizeText={formatBytes(att.sizeBytes)}
                        disabled={submitting}
                        t={t}
                        onOpen={() => { onOpenPath(att.path) }}
                      />
                    </div>
                    <div className="dsh-cc-item-badges">
                      {att.sharedByOtherSessions ? (
                        <span
                          className="dsh-cc-badge dsh-cc-badge-warn"
                          title={att.sharedSessionTitles?.join(', ')}
                        >
                          {att.sharedSessionTitles && att.sharedSessionTitles.length > 0
                            ? t('dialog.badge.sharedWithTitles', {
                                titles: att.sharedSessionTitles
                                  .slice(0, 2)
                                  .map(itemTitle => t('dialog.workspace.titleFormat', { title: itemTitle }))
                                  .join(t('dialog.workspace.titleJoiner')),
                                count: att.sharedCount,
                              })
                            : t('dialog.badge.shared', { count: att.sharedCount })}
                        </span>
                      ) : (
                        <span className="dsh-cc-badge">{t('dialog.badge.exclusive')}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

function DeleteConversationForm({
  target,
  t,
  onClose,
  onNotify,
}: {
  readonly target: DeleteDialogTarget
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onNotify: (message: string, success: boolean) => void
}) {
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [inspection, setInspection] = useState<InspectSessionResponse | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<Set<string>>(() => new Set())
  const [selectedArtifactPaths, setSelectedArtifactPaths] = useState<Set<string>>(() => new Set())
  const [deleteWorkspace, setDeleteWorkspace] = useState(false)
  const [forceStopActive, setForceStopActive] = useState(false)
  const [mode, setMode] = useState<DeletionMode>('trash')

  type OpenSection = 'attachments' | 'agentMedia' | 'artifacts' | 'workspace' | null
  const [openSection, setOpenSection] = useState<OpenSection>(null)
  const toggleSection = useCallback((section: Exclude<OpenSection, null>): void => {
    setOpenSection(prev => (prev === section ? null : section))
  }, [])

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    setSubmitError(null)
    setOpenSection(null)

    inspectSession(target.sessionId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setInspection(data)
        // Auto-select exclusive items; never auto-select shared attachments or workspace.
        setSelectedAttachmentIds(new Set(
          data.attachments.filter(att => !att.sharedByOtherSessions).map(att => att.id),
        ))
        setSelectedArtifactPaths(new Set())
        setDeleteWorkspace(false)
        setForceStopActive(!data.activity.active)
        setLoading(false)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        const message = reason instanceof Error ? reason.message : String(reason)
        setLoadError(message)
        setLoading(false)
      })

    return () => {
      controller.abort()
    }
  }, [target.sessionId, reloadNonce])

  const handleClose = useCallback((): void => {
    if (submitting) return
    onClose()
  }, [submitting, onClose])

  const userAttachments = useMemo(
    () => (inspection ? inspection.attachments.filter(att => att.source !== 'agent') : []),
    [inspection],
  )
  const agentMedia = useMemo(
    () => (inspection ? inspection.attachments.filter(att => att.source === 'agent') : []),
    [inspection],
  )

  const toggleAttachment = useCallback((id: string, checked: boolean): void => {
    setSelectedAttachmentIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const updateGroupSelection = useCallback((
    items: readonly AttachmentCandidate[],
    action: 'all' | 'exclusive' | 'clear',
  ): void => {
    setSelectedAttachmentIds((prev) => {
      const next = new Set(prev)
      for (const item of items) {
        if (action === 'all') next.add(item.id)
        else if (action === 'exclusive') {
          if (!item.sharedByOtherSessions) next.add(item.id)
          else next.delete(item.id)
        } else {
          next.delete(item.id)
        }
      }
      return next
    })
  }, [])

  const toggleArtifact = useCallback((artifactPath: string, checked: boolean): void => {
    setSelectedArtifactPaths((prev) => {
      const next = new Set(prev)
      if (checked) next.add(artifactPath)
      else next.delete(artifactPath)
      return next
    })
  }, [])

  const selectAllArtifacts = useCallback((): void => {
    if (!inspection) return
    setSelectedArtifactPaths(new Set(inspection.artifacts.map(item => item.path)))
  }, [inspection])

  const clearAllArtifacts = useCallback((): void => {
    setSelectedArtifactPaths(new Set())
  }, [])

  const summary = useMemo(() => {
    if (!inspection) return { optionalItems: 0, totalBytes: 0 }
    let optionalItems = selectedAttachmentIds.size + selectedArtifactPaths.size
    let totalBytes = inspection.sessionSizeBytes + inspection.projCacheSizeBytes

    for (const att of inspection.attachments) {
      if (selectedAttachmentIds.has(att.id)) totalBytes += att.sizeBytes
    }
    for (const art of inspection.artifacts) {
      if (selectedArtifactPaths.has(art.path)) totalBytes += art.sizeBytes
    }
    if (deleteWorkspace && inspection.workspace?.exists) {
      optionalItems += 1
      totalBytes += inspection.workspace.approxSizeBytes ?? 0
    }
    return { optionalItems, totalBytes }
  }, [inspection, selectedAttachmentIds, selectedArtifactPaths, deleteWorkspace])

  const hasSharedSelected = useMemo(() => {
    if (!inspection) return false
    return inspection.attachments.some(att => att.sharedByOtherSessions && selectedAttachmentIds.has(att.id))
  }, [inspection, selectedAttachmentIds])

  const canConfirm = !loading
    && !submitting
    && inspection !== null
    && (!inspection.activity.active || forceStopActive)

  const handleConfirm = useCallback((): void => {
    if (!inspection || !canConfirm) return
    setSubmitting(true)
    setSubmitError(null)

    deleteSession({
      sessionId: inspection.sessionId,
      mode,
      attachmentIds: [...selectedAttachmentIds],
      artifactPaths: [...selectedArtifactPaths],
      deleteWorkspace,
      allowSharedAttachments: hasSharedSelected,
      forceStopActive,
    })
      .then((result) => {
        setSubmitting(false)
        const displayTitle = target.displayTitle || result.title || inspection.title
        if (result.failed.length > 0) {
          onNotify(
            t('toast.deletedPartial', {
              title: displayTitle,
              failed: result.failed.length,
            }),
            true,
          )
        } else {
          onNotify(
            t('toast.deleted', {
              title: displayTitle,
              size: formatBytes(result.freedBytes),
            }),
            true,
          )
        }
        onClose()
      })
      .catch((reason: unknown) => {
        setSubmitting(false)
        if (reason instanceof CleanerClientError && reason.code === 'session-active') {
          setForceStopActive(false)
        }
        setSubmitError(reason instanceof Error ? reason.message : String(reason))
      })
  }, [
    inspection,
    canConfirm,
    mode,
    selectedAttachmentIds,
    selectedArtifactPaths,
    deleteWorkspace,
    hasSharedSelected,
    forceStopActive,
    target.displayTitle,
    onNotify,
    t,
    onClose,
  ])

  const handleOpenPath = useCallback((targetPath: string): void => {
    if (!inspection) return
    openInspectedPath(inspection.sessionId, targetPath).catch((reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason)
      onNotify(t('toast.openFailed', { error: message }), false)
    })
  }, [inspection, onNotify, t])

  const workspaceSharedWarning = useMemo(() => {
    const ws = inspection?.workspace
    if (!ws || ws.otherSessionCount <= 0) return null
    const samples = ws.otherSessionSampleTitles ?? []
    if (samples.length === 0) {
      return t('dialog.workspace.warning', { count: ws.otherSessionCount })
    }
    const formattedTitles = samples
      .map(title => t('dialog.workspace.titleFormat', { title }))
      .join(t('dialog.workspace.titleJoiner'))
    if (ws.otherSessionCount > samples.length) {
      return t('dialog.workspace.sharedMore', {
        titles: formattedTitles,
        count: ws.otherSessionCount,
        more: ws.otherSessionCount - samples.length,
      })
    }
    return t('dialog.workspace.sharedExact', {
      titles: formattedTitles,
      count: ws.otherSessionCount,
    })
  }, [inspection, t])

  const activityKindsText = useMemo(() => {
    if (!inspection || inspection.activity.kinds.length === 0) return ''
    return inspection.activity.kinds
      .map(kind => t(`activity.${kind}`))
      .join(', ')
  }, [inspection, t])

  const footer = (
    <div className="dsh-cc-footer">
      <div className="dsh-cc-footer-summary">
        {inspection !== null
          ? t('dialog.summary', {
              items: summary.optionalItems,
              size: formatBytes(summary.totalBytes),
            })
          : null}
      </div>
      <div className="dsh-cc-footer-buttons">
        <Button variant="outline" disabled={submitting} onClick={handleClose}>
          {t('dialog.cancel')}
        </Button>
        <Button
          variant="primary"
          className="dsh-cc-danger-btn"
          disabled={!canConfirm}
          onClick={handleConfirm}
        >
          {submitting
            ? t('dialog.deleting')
            : mode === 'permanent'
              ? t('dialog.confirmPermanent')
              : t('dialog.confirm')}
        </Button>
      </div>
    </div>
  )

  const artifactsOpen = openSection === 'artifacts'
  const workspaceOpen = openSection === 'workspace'

  return (
    <Modal
      open
      tone="warning"
      className="dsh-cc-modal"
      title={t('dialog.title')}
      closeLabel={t('dialog.close')}
      onClose={handleClose}
      footer={footer}
    >
      <div className="dsh-cc-body">
        <div className="dsh-cc-meta">
          <div className="dsh-cc-meta-title">
            {target.displayTitle || inspection?.title || target.sessionId}
          </div>
          <div className="dsh-cc-meta-sub">
            <span>{t('dialog.meta.sessionId')}: {target.sessionId}</span>
            {inspection?.createdAt
              ? <span>{t('dialog.meta.createdAt')}: {new Date(inspection.createdAt).toLocaleString()}</span>
              : null}
          </div>
        </div>

        {loading ? (
          <div className="dsh-cc-card">{t('dialog.loading')}</div>
        ) : loadError !== null ? (
          <div className="dsh-cc-alert dsh-cc-alert-danger">
            <div>{t('dialog.loadFailed', { error: loadError })}</div>
            <div style={{ marginTop: 8 }}>
              <Button variant="outline" size="sm" onClick={() => { setReloadNonce(n => n + 1) }}>
                {t('dialog.retry')}
              </Button>
            </div>
          </div>
        ) : inspection !== null ? (
          <>
            {inspection.activity.active ? (
              <div className="dsh-cc-alert dsh-cc-alert-warn">
                <div>{t('dialog.activeWarning', { kinds: activityKindsText })}</div>
                <div style={{ marginTop: 8 }}>
                  <Checkbox
                    checked={forceStopActive}
                    onChange={setForceStopActive}
                    label={t('dialog.activeForceConfirm')}
                  />
                </div>
              </div>
            ) : null}

            {/* 1. Required session logs + projection cache */}
            <div className="dsh-cc-ctrl-hint">{t('dialog.hint.ctrlClick')}</div>
            <div className="dsh-cc-section">
              <div className="dsh-cc-section-header">
                <span className="dsh-cc-section-title">{t('dialog.section.session')}</span>
              </div>
              <div className="dsh-cc-card">
                <div
                  className="dsh-cc-item"
                  title={t('dialog.action.openTip')}
                  onClickCapture={(event) => { handleCtrlOpenCapture(event, inspection.sessionDir, handleOpenPath) }}
                >
                  <div className="dsh-cc-item-top">
                    <Checkbox
                      checked
                      disabled
                      className="dsh-cc-item-check"
                      onChange={() => {}}
                      label={t('dialog.section.sessionDesc')}
                    />
                    <ItemOpenControls
                      sizeText={formatBytes(inspection.sessionSizeBytes + inspection.projCacheSizeBytes)}
                      disabled={submitting}
                      t={t}
                      onOpen={() => { handleOpenPath(inspection.sessionDir) }}
                    />
                  </div>
                  <div className="dsh-cc-item-badges">
                    <span className="dsh-cc-badge">{t('dialog.badge.required')}</span>
                    {inspection.subagentSessionIds.length > 0 ? (
                      <span className="dsh-cc-badge">
                        {t('dialog.badge.subagents', { count: inspection.subagentSessionIds.length })}
                      </span>
                    ) : null}
                  </div>
                  <div className="dsh-cc-item-path">{inspection.sessionDir}</div>
                </div>
              </div>
            </div>

            {/* 2. User-uploaded attachments (collapsed by default) */}
            <AttachmentDisclosureSection
              title={t('dialog.section.attachments', { count: userAttachments.length })}
              emptyText={t('dialog.section.attachmentsEmpty')}
              items={userAttachments}
              isOpen={openSection === 'attachments'}
              submitting={submitting}
              selectedIds={selectedAttachmentIds}
              t={t}
              onToggleOpen={() => { toggleSection('attachments') }}
              onToggleItem={toggleAttachment}
              onSelectAll={() => { updateGroupSelection(userAttachments, 'all') }}
              onSelectExclusive={() => { updateGroupSelection(userAttachments, 'exclusive') }}
              onClearAll={() => { updateGroupSelection(userAttachments, 'clear') }}
              onOpenPath={handleOpenPath}
            />

            {/* 3. AI / Subagent media cache (collapsed by default) */}
            <AttachmentDisclosureSection
              title={t('dialog.section.agentMedia', { count: agentMedia.length })}
              emptyText={t('dialog.section.agentMediaEmpty')}
              noteText={t('dialog.agentMedia.note')}
              items={agentMedia}
              isOpen={openSection === 'agentMedia'}
              submitting={submitting}
              selectedIds={selectedAttachmentIds}
              t={t}
              onToggleOpen={() => { toggleSection('agentMedia') }}
              onToggleItem={toggleAttachment}
              onSelectAll={() => { updateGroupSelection(agentMedia, 'all') }}
              onSelectExclusive={() => { updateGroupSelection(agentMedia, 'exclusive') }}
              onClearAll={() => { updateGroupSelection(agentMedia, 'clear') }}
              onOpenPath={handleOpenPath}
            />

            {/* 4. Optional tool-generated files & folders (collapsed by default) */}
            <div className="dsh-cc-disclosure">
              <button
                type="button"
                className="dsh-cc-disclosure-trigger"
                aria-expanded={artifactsOpen}
                onClick={() => { toggleSection('artifacts') }}
              >
                <span className="dsh-cc-disclosure-left">
                  <span className="dsh-cc-chevron" data-open={artifactsOpen} aria-hidden="true">▶</span>
                  <span className="dsh-cc-section-title">
                    {t('dialog.section.artifacts', { count: inspection.artifacts.length })}
                  </span>
                </span>
                <span className={selectedArtifactPaths.size > 0 ? 'dsh-cc-badge dsh-cc-badge-warn' : 'dsh-cc-badge'}>
                  {inspection.artifacts.length === 0
                    ? t('dialog.summary.none')
                    : t('dialog.summary.selected', {
                        selected: selectedArtifactPaths.size,
                        total: inspection.artifacts.length,
                      })}
                </span>
              </button>
              {artifactsOpen ? (
                <div className="dsh-cc-disclosure-content">
                  {inspection.artifacts.length === 0 ? (
                    <div className="dsh-cc-empty">{t('dialog.section.artifactsEmpty')}</div>
                  ) : (
                    <>
                      <div className="dsh-cc-disclosure-toolbar">
                        <div className="dsh-cc-link-actions">
                          <button
                            type="button"
                            className="dsh-cc-link-btn"
                            disabled={submitting}
                            onClick={selectAllArtifacts}
                          >
                            {t('dialog.action.selectAll')}
                          </button>
                          <button
                            type="button"
                            className="dsh-cc-link-btn"
                            disabled={submitting}
                            onClick={clearAllArtifacts}
                          >
                            {t('dialog.action.clearAll')}
                          </button>
                        </div>
                      </div>
                      <div className="dsh-cc-list">
                        {inspection.artifacts.map(art => (
                          <div
                            key={art.path}
                            className="dsh-cc-item"
                            title={`${art.path}\n${t('dialog.action.openTip')}`}
                            onClickCapture={(event) => { handleCtrlOpenCapture(event, art.path, handleOpenPath) }}
                          >
                            <div className="dsh-cc-item-top">
                              <Checkbox
                                checked={selectedArtifactPaths.has(art.path)}
                                disabled={submitting}
                                className="dsh-cc-item-check"
                                onChange={(checked) => { toggleArtifact(art.path, checked) }}
                                label={art.relativePath}
                              />
                              <ItemOpenControls
                                sizeText={formatBytes(art.sizeBytes)}
                                disabled={submitting}
                                t={t}
                                onOpen={() => { handleOpenPath(art.path) }}
                              />
                            </div>
                            <div className="dsh-cc-item-badges">
                              <span className="dsh-cc-badge">
                                {art.kind === 'directory' ? t('dialog.badge.dir') : t('dialog.badge.file')}
                              </span>
                            </div>
                            {art.relativePath !== art.path ? (
                              <div className="dsh-cc-item-path">{art.path}</div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              ) : null}
            </div>

            {/* 5. Optional workspace / CWD directory (collapsed by default) */}
            <div className={deleteWorkspace ? 'dsh-cc-disclosure dsh-cc-disclosure-danger' : 'dsh-cc-disclosure'}>
              <button
                type="button"
                className="dsh-cc-disclosure-trigger"
                aria-expanded={workspaceOpen}
                onClick={() => { toggleSection('workspace') }}
              >
                <span className="dsh-cc-disclosure-left">
                  <span className="dsh-cc-chevron" data-open={workspaceOpen} aria-hidden="true">▶</span>
                  <span className="dsh-cc-section-title">{t('dialog.section.workspace')}</span>
                </span>
                <span className={deleteWorkspace ? 'dsh-cc-badge dsh-cc-badge-danger' : 'dsh-cc-badge'}>
                  {!inspection.workspace || !inspection.workspace.exists
                    ? t('dialog.summary.none')
                    : deleteWorkspace
                      ? t('dialog.summary.checkedDanger')
                      : t('dialog.summary.unchecked')}
                </span>
              </button>
              {workspaceOpen ? (
                <div className="dsh-cc-disclosure-content">
                  {!inspection.workspace || !inspection.workspace.exists ? (
                    <div className="dsh-cc-empty">{t('dialog.section.workspaceEmpty')}</div>
                  ) : (
                    <>
                      <div
                        className="dsh-cc-item"
                        title={t('dialog.action.openTip')}
                        onClickCapture={(event) => {
                          if (inspection.workspace) {
                            handleCtrlOpenCapture(event, inspection.workspace.path, handleOpenPath)
                          }
                        }}
                      >
                        <div className="dsh-cc-item-top">
                          <Checkbox
                            checked={deleteWorkspace}
                            disabled={submitting}
                            className="dsh-cc-item-check"
                            onChange={setDeleteWorkspace}
                            label={t('dialog.workspace.toggle')}
                          />
                          <ItemOpenControls
                            sizeText={inspection.workspace.approxSizeBytes !== undefined
                              ? `${inspection.workspace.truncatedSize ? '≥ ' : ''}${formatBytes(inspection.workspace.approxSizeBytes)}`
                              : undefined}
                            disabled={submitting}
                            t={t}
                            onOpen={() => {
                              if (inspection.workspace) handleOpenPath(inspection.workspace.path)
                            }}
                          />
                        </div>
                        <div className="dsh-cc-item-badges">
                          {inspection.workspace.isDefaultWorkspace ? (
                            <span className="dsh-cc-badge dsh-cc-badge-danger">
                              {t('dialog.badge.defaultWorkspace')}
                            </span>
                          ) : null}
                          {inspection.workspace.otherSessionCount > 0 ? (
                            <span className="dsh-cc-badge dsh-cc-badge-warn">
                              {t('dialog.badge.otherSessions', { count: inspection.workspace.otherSessionCount })}
                            </span>
                          ) : null}
                        </div>
                        <div className="dsh-cc-item-path">{inspection.workspace.path}</div>
                      </div>
                      {(workspaceSharedWarning !== null || inspection.workspace.isDefaultWorkspace) ? (
                        <div className="dsh-cc-alert dsh-cc-alert-danger">
                          {workspaceSharedWarning !== null ? <div>{workspaceSharedWarning}</div> : null}
                          {inspection.workspace.isDefaultWorkspace ? (
                            <div style={workspaceSharedWarning !== null ? { marginTop: 6 } : undefined}>
                              {t('dialog.workspace.defaultWarning')}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </div>

            {/* 6. Deletion mode */}
            <div className="dsh-cc-section">
              <div className="dsh-cc-section-header">
                <span className="dsh-cc-section-title">{t('dialog.mode.label')}</span>
              </div>
              <div className="dsh-cc-mode-group">
                <label className="dsh-cc-mode-option" data-active={mode === 'trash'}>
                  <input
                    type="radio"
                    name="dsh-cc-mode"
                    checked={mode === 'trash'}
                    disabled={submitting}
                    onChange={() => { setMode('trash') }}
                  />
                  <span>{t('dialog.mode.trash')}</span>
                </label>
                <label className="dsh-cc-mode-option" data-danger="true" data-active={mode === 'permanent'}>
                  <input
                    type="radio"
                    name="dsh-cc-mode"
                    checked={mode === 'permanent'}
                    disabled={submitting}
                    onChange={() => { setMode('permanent') }}
                  />
                  <span>{t('dialog.mode.permanent')}</span>
                </label>
              </div>
            </div>

            {submitError !== null ? (
              <div className="dsh-cc-alert dsh-cc-alert-danger" role="alert">
                {t('toast.failed', { error: submitError })}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  )
}
