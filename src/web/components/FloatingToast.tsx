import { useEffect } from 'react'
import { AlertTriangle, CheckCircle2, X, XCircle } from 'lucide-react'

export interface ToastNotice {
  id: number
  kind: 'success' | 'warn' | 'error'
  text: string
}

interface Props {
  notice: ToastNotice | null
  onClose: () => void
}

export function FloatingToast({ notice, onClose }: Props) {
  useEffect(() => {
    if (!notice) return
    const ttl = notice.kind === 'success' ? 4000 : 12_000
    const timer = setTimeout(onClose, ttl)
    return () => clearTimeout(timer)
  }, [notice, onClose])

  if (!notice) return null

  const Icon = notice.kind === 'success' ? CheckCircle2 : notice.kind === 'warn' ? AlertTriangle : XCircle

  return (
    <div className="toast-viewport" role="status" aria-live="polite">
      <div className={`toast-card ${notice.kind}`}>
        <Icon size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div className="toast-text">{notice.text}</div>
        <button type="button" className="btn btn-ghost btn-sm toast-close" onClick={onClose} aria-label="关闭提示">
          <X size={14} />
        </button>
      </div>
    </div>
  )
}
