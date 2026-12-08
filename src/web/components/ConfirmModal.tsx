import { useEffect, useState, type ReactNode } from 'react'
import { AlertTriangle, X } from 'lucide-react'

export interface ConfirmModalProps {
  title: string
  description: ReactNode
  confirmText?: string
  cancelText?: string
  danger?: boolean
  checkbox?: {
    label: string
    hint?: string
    defaultChecked?: boolean
  }
  onCancel: () => void
  onConfirm: (checked: boolean) => Promise<void> | void
}

export function ConfirmModal({
  title,
  description,
  confirmText = '确认',
  cancelText = '取消',
  danger = true,
  checkbox,
  onCancel,
  onConfirm,
}: ConfirmModalProps) {
  const [checked, setChecked] = useState(Boolean(checkbox?.defaultChecked))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onCancel])

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await onConfirm(checked)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => !busy && onCancel()}>
      <div className="modal-card" style={{ maxWidth: 460 }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {danger && <AlertTriangle size={16} color="#f87171" />}
            <span>{title}</span>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="banner error">{error}</div>}
          <div style={{ color: 'var(--text)', lineHeight: 1.6 }}>{description}</div>

          {checkbox && (
            <label
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 10,
                padding: '10px 12px',
                borderRadius: 8,
                background: checked ? 'rgba(239, 68, 68, 0.08)' : '#141416',
                border: `1px solid ${checked ? 'rgba(239, 68, 68, 0.35)' : 'var(--border)'}`,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={e => setChecked(e.target.checked)}
                disabled={busy}
                style={{ marginTop: 3, accentColor: '#ef4444', cursor: 'pointer' }}
              />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 500, color: checked ? '#fca5a5' : 'var(--text)' }}>{checkbox.label}</div>
                {checkbox.hint && <div className="row-desc">{checkbox.hint}</div>}
              </div>
            </label>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>
            {cancelText}
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? '处理中…' : confirmText}
          </button>
        </div>
      </div>
    </div>
  )
}
