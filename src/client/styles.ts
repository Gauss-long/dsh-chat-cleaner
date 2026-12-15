const STYLE_ELEMENT_ID = 'dsh-conversation-cleaner-styles'

const CSS_TEXT = `
.dsh-cc-modal {
  width: min(560px, 100%) !important;
  max-height: 100%;
}

.dsh-cc-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  max-height: min(68vh, 600px);
  overflow-x: hidden;
  overflow-y: auto;
  padding-right: 4px;
  font-size: 13px;
  line-height: 1.45;
  color: var(--dsw-alias-text-primary, inherit);
}

.dsh-cc-body > * {
  flex: 0 0 auto;
}

.dsh-cc-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.08));
  border: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.18));
}

.dsh-cc-meta-title {
  font-weight: 600;
  font-size: 14px;
  word-break: break-word;
}

.dsh-cc-meta-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.dsh-cc-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.dsh-cc-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.dsh-cc-section-title {
  font-weight: 600;
  font-size: 13px;
}

.dsh-cc-link-actions {
  display: flex;
  gap: 10px;
  margin-left: auto;
}

.dsh-cc-link-btn {
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--dsw-alias-text-link, #3b82f6);
}

.dsh-cc-link-btn:hover:not(:disabled) {
  text-decoration: underline;
}

.dsh-cc-link-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dsh-cc-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.18));
  background: var(--dsw-alias-bg-elevated, transparent);
  min-width: 0;
}

.dsh-cc-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 260px;
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 4px;
}

.dsh-cc-list > * {
  flex: 0 0 auto;
}

.dsh-cc-card-danger {
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.06);
}

.dsh-cc-disclosure {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.18));
  background: var(--dsw-alias-bg-elevated, transparent);
  overflow: hidden;
  min-width: 0;
}

.dsh-cc-disclosure-danger {
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.06);
}

.dsh-cc-disclosure-trigger {
  flex: 0 0 auto;
  width: 100%;
  min-height: 40px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease;
}

.dsh-cc-disclosure-trigger:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.08));
}

.dsh-cc-disclosure-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsh-cc-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  font-size: 10px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
  transition: transform 0.15s ease;
  flex-shrink: 0;
}

.dsh-cc-chevron[data-open="true"] {
  transform: rotate(90deg);
}

.dsh-cc-disclosure-content {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-top: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.15));
  min-width: 0;
}

.dsh-cc-disclosure-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
}

.dsh-cc-toolbar-hint {
  font-size: 11px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
}

.dsh-cc-item {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 8px;
  transition: background-color 0.12s ease;
}

.dsh-cc-item:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.08));
}

.dsh-cc-item-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.dsh-cc-item-check {
  flex: 1 1 auto;
  min-width: 0;
}

.dsh-cc-item-check > span:last-child {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.dsh-cc-item-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-left: 24px;
}

.dsh-cc-item-path {
  padding-left: 24px;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.dsh-cc-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.5;
  background: var(--dsw-alias-bg-secondary, rgba(127, 127, 127, 0.14));
  color: var(--dsw-alias-text-secondary, inherit);
  white-space: nowrap;
}

.dsh-cc-badge-warn {
  background: rgba(245, 158, 11, 0.16);
  color: #d97706;
}

.dsh-cc-badge-danger {
  background: rgba(220, 38, 38, 0.15);
  color: #dc2626;
}

.dsh-cc-size {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  padding-top: 1px;
}

.dsh-cc-item-right {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.dsh-cc-open-btn {
  background: transparent;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.25));
  border-radius: 6px;
  padding: 1px 7px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-text-link, #3b82f6);
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.dsh-cc-open-btn:hover:not(:disabled) {
  background: rgba(59, 130, 246, 0.08);
  border-color: rgba(59, 130, 246, 0.45);
}

.dsh-cc-open-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dsh-cc-ctrl-hint {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
  padding: 0 2px;
}

.dsh-cc-empty {
  font-size: 12px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
  padding: 4px 2px;
}

.dsh-cc-alert {
  flex: 0 0 auto;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.dsh-cc-alert-warn {
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(245, 158, 11, 0.35);
  color: var(--dsw-alias-text-primary, inherit);
}

.dsh-cc-alert-danger {
  background: rgba(220, 38, 38, 0.1);
  border: 1px solid rgba(220, 38, 38, 0.38);
  color: #ef4444;
}

.dsh-cc-mode-group {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
}

.dsh-cc-mode-option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.22));
  cursor: pointer;
  font-size: 12px;
  user-select: none;
}

.dsh-cc-mode-option[data-active="true"] {
  border-color: var(--dsw-alias-border-focus, #3b82f6);
  background: rgba(59, 130, 246, 0.08);
}

.dsh-cc-mode-option[data-danger="true"][data-active="true"] {
  border-color: #dc2626;
  background: rgba(220, 38, 38, 0.09);
}

.dsh-cc-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  flex-wrap: wrap;
}

.dsh-cc-footer-summary {
  font-size: 12px;
  color: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
}

.dsh-cc-footer-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.dsh-cc-danger-btn {
  background-color: #dc2626 !important;
  border-color: #dc2626 !important;
  color: #ffffff !important;
}

.dsh-cc-danger-btn:hover:not(:disabled) {
  background-color: #b91c1c !important;
  border-color: #b91c1c !important;
}

.dsh-cc-danger-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
`

export function ensureCleanerStyles(): void {
  if (typeof document === 'undefined') return
  const existing = document.getElementById(STYLE_ELEMENT_ID)
  if (existing !== null) {
    existing.textContent = CSS_TEXT
    return
  }
  const style = document.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = CSS_TEXT
  document.head.appendChild(style)
}

export function removeCleanerStyles(): void {
  if (typeof document === 'undefined') return
  document.getElementById(STYLE_ELEMENT_ID)?.remove()
}
