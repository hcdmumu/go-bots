import { useState } from 'react'
import { X } from 'lucide-react'
import type { CreateBotInput, HarnessDescriptor, HarnessProvider, PermissionMode } from '../../shared/types.ts'

interface Props {
  harnesses: HarnessDescriptor[]
  onClose: () => void
  onCreate: (input: CreateBotInput) => Promise<void>
}

const AVATARS = ['🤖', '🧠', '🛠️', '⚡', '🦊', '🐳', '📊', '🔍']

export function CreateBotModal({ harnesses, onClose, onCreate }: Props) {
  const defaultHarness = harnesses.find(h => h.available)?.id ?? 'antigravity'
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState('🤖')
  const [description, setDescription] = useState('')
  const [provider, setProvider] = useState<HarnessProvider>(defaultHarness)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('full-access')
  const [boundProject, setBoundProject] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setSubmitting(true)
    setError(null)
    try {
      await onCreate({
        name: name.trim(),
        avatar,
        description: description.trim(),
        harness: { provider },
        permissionMode,
        ...(boundProject.trim() ? { boundProject: boundProject.trim() } : {}),
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal-card" onClick={e => e.stopPropagation()} onSubmit={submit}>
        <div className="modal-header">
          <span>新建本地 Bot</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="banner error">{error}</div>}

          <div className="field">
            <label className="field-label">头像</label>
            <div className="chip-list">
              {AVATARS.map(icon => (
                <button
                  key={icon}
                  type="button"
                  className={`btn btn-sm ${avatar === icon ? 'btn-primary' : ''}`}
                  onClick={() => setAvatar(icon)}
                >
                  {icon}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label className="field-label">Bot 名称 *</label>
            <input
              className="input"
              placeholder="例如：EC-DW-Master 或 研发值班助手"
              value={name}
              onChange={e => setName(e.target.value)}
              autoFocus
              required
            />
          </div>

          <div className="field">
            <label className="field-label">职责简介（写入 SOUL.md）</label>
            <input
              className="input"
              placeholder="一句话说明这个 Bot 负责什么"
              value={description}
              onChange={e => setDescription(e.target.value)}
            />
          </div>

          <div className="grid-2">
            <div className="field">
              <label className="field-label">默认 Harness</label>
              <select className="select" value={provider} onChange={e => setProvider(e.target.value as HarnessProvider)}>
                {harnesses.map(h => (
                  <option key={h.id} value={h.id}>
                    {h.label} {h.available ? '' : '(未检测到 CLI)'}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label">权限模式</label>
              <select
                className="select"
                value={permissionMode}
                onChange={e => setPermissionMode(e.target.value as PermissionMode)}
              >
                <option value="full-access">Full Access（默认最大权限）</option>
                <option value="workspace-write">Workspace Write（工作区可写）</option>
                <option value="read-only">Read-only（只读分析）</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label className="field-label">绑定项目目录（可选，留空则为独立 Bot 文件夹）</label>
            <input
              className="input mono"
              placeholder="/Users/you/projects/my-repo"
              value={boundProject}
              onChange={e => setBoundProject(e.target.value)}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting || !name.trim()}>
            {submitting ? '创建中…' : '创建 Bot'}
          </button>
        </div>
      </form>
    </div>
  )
}
