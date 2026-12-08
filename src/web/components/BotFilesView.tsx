import { useEffect, useState } from 'react'
import { FileCode, FileText, Folder, Lock, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import type { BotFileEntry } from '../../shared/types.ts'
import { api } from '../api.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { FloatingToast, type ToastNotice } from './FloatingToast.tsx'

interface Props {
  botId: string
  botSlug: string
  workspaceDir: string
  initialFile?: string | null
  onFilesChanged: () => void
}

export function BotFilesView({ botId, botSlug, workspaceDir, initialFile, onFilesChanged }: Props) {
  const [files, setFiles] = useState<BotFileEntry[]>([])
  const [search, setSearch] = useState('')
  const [selectedPath, setSelectedPath] = useState<string>(initialFile || 'SOUL.md')
  const [content, setContent] = useState('')
  const [readonly, setReadonly] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<ToastNotice | null>(null)
  const [newTopic, setNewTopic] = useState('')
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false)

  const reloadList = async () => {
    const list = await api.listFiles(botId)
    setFiles(list)
  }

  useEffect(() => {
    void reloadList()
  }, [botId])

  useEffect(() => {
    if (initialFile) setSelectedPath(initialFile)
  }, [initialFile])

  useEffect(() => {
    if (!selectedPath) return
    let active = true
    setNotice(null)
    api
      .readFile(botId, selectedPath)
      .then(data => {
        if (!active) return
        setContent(data.content)
        setReadonly(data.readonly)
        setDirty(false)
      })
      .catch(err => {
        if (!active) return
        setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
      })
    return () => {
      active = false
    }
  }, [botId, selectedPath])

  const saveFile = async () => {
    setSaving(true)
    setNotice(null)
    try {
      await api.writeFile(botId, selectedPath, content)
      setDirty(false)
      setNotice({ id: Date.now(), kind: 'success', text: `已保存 ${selectedPath}` })
      await reloadList()
      onFilesChanged()
    } catch (err) {
      setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }

  const createMemoryTopic = async () => {
    const raw = newTopic.trim().replace(/\.md$/i, '')
    if (!raw) return
    const safe = raw.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
    const path = `memory/${safe}.md`
    try {
      await api.writeFile(botId, path, `# ${raw}\n\n- ${new Date().toISOString().slice(0, 10)}: \n`)
      setNewTopic('')
      await reloadList()
      setSelectedPath(path)
      onFilesChanged()
    } catch (err) {
      setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const deleteCurrentFile = async () => {
    try {
      await api.deleteFile(botId, selectedPath)
      setConfirmDeleteFile(false)
      setNotice({ id: Date.now(), kind: 'success', text: `已删除 ${selectedPath}` })
      await reloadList()
      setSelectedPath('MEMORY.md')
      onFilesChanged()
    } catch (err) {
      setConfirmDeleteFile(false)
      setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const filtered = files.filter(
    f => !search.trim() || f.path.toLowerCase().includes(search.trim().toLowerCase()),
  )
  const canDelete = !readonly && selectedPath !== 'SOUL.md' && selectedPath !== 'MEMORY.md'

  return (
    <div className="split-view">
      <FloatingToast notice={notice} onClose={() => setNotice(null)} />
      <div className="split-list">
        <div className="split-list-header">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <strong className="mono">{botSlug}</strong>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void reloadList()}>
              <RefreshCw size={13} />
            </button>
          </div>
          <input
            className="input"
            placeholder="Search files…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              className="input"
              style={{ flex: 1, fontSize: 12 }}
              placeholder="新建 memory/<topic>.md"
              value={newTopic}
              onChange={e => setNewTopic(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && void createMemoryTopic()}
            />
            <button type="button" className="btn btn-sm" onClick={() => void createMemoryTopic()}>
              <Plus size={13} />
            </button>
          </div>
        </div>

        <div className="split-list-body">
          {filtered.map(entry => {
            const depth = entry.path.split('/').length - 1
            if (entry.kind === 'directory') {
              return (
                <div
                  key={entry.path}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    paddingLeft: 10 + depth * 16,
                    color: 'var(--text-muted)',
                    fontSize: 12.5,
                  }}
                >
                  <Folder size={14} />
                  <span>{entry.name}</span>
                </div>
              )
            }
            return (
              <button
                key={entry.path}
                type="button"
                className={`list-item ${selectedPath === entry.path ? 'active' : ''}`}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '7px 10px',
                  paddingLeft: 10 + depth * 16,
                }}
                onClick={() => setSelectedPath(entry.path)}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  {entry.name.endsWith('.json') ? <FileCode size={14} /> : <FileText size={14} />}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {entry.name}
                  </span>
                </span>
                {entry.readonly && <Lock size={12} color="var(--text-dim)" />}
              </button>
            )
          })}
        </div>
      </div>

      <div className="split-detail">
        <div className="split-detail-header">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong className="mono">{selectedPath}</strong>
              {readonly && <span className="badge">自动管理（只读）</span>}
              {dirty && <span className="badge amber">未保存</span>}
            </div>
            <div className="row-desc mono">{workspaceDir}/{selectedPath}</div>
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {canDelete && (
              <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirmDeleteFile(true)}>
                <Trash2 size={13} /> 删除
              </button>
            )}
            {!readonly && (
              <button type="button" className="btn btn-primary btn-sm" disabled={!dirty || saving} onClick={saveFile}>
                <Save size={13} /> {saving ? '保存中…' : '保存'}
              </button>
            )}
          </div>
        </div>

        <div className="split-detail-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <textarea
            className="textarea"
            style={{ flex: 1, minHeight: 420 }}
            value={content}
            readOnly={readonly}
            onChange={e => {
              setContent(e.target.value)
              setDirty(true)
            }}
          />
        </div>
      </div>

      {confirmDeleteFile && (
        <ConfirmModal
          title="删除文件"
          confirmText="确认删除"
          danger
          description={
            <>
              确定删除文件 <code className="mono">{selectedPath}</code> 吗？此操作不可恢复。
            </>
          }
          onCancel={() => setConfirmDeleteFile(false)}
          onConfirm={deleteCurrentFile}
        />
      )}
    </div>
  )
}
