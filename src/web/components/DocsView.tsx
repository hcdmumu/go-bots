import { useEffect, useState } from 'react'
import { BookOpen, FileText } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from '../api.ts'

export function DocsView() {
  const [docsDir, setDocsDir] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [selected, setSelected] = useState<string>('README.md')
  const [content, setContent] = useState('')

  useEffect(() => {
    api.listDocs().then(res => {
      setDocsDir(res.docsDir)
      setFiles(res.files)
      if (res.files.length > 0 && !res.files.includes(selected)) {
        setSelected(res.files[0]!)
      }
    }).catch(() => {})
  }, [])

  useEffect(() => {
    if (!selected) return
    api.readDoc(selected).then(res => setContent(res.content)).catch(() => {})
  }, [selected])

  return (
    <div className="split-view">
      <div className="split-list">
        <div className="split-list-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <BookOpen size={15} />
            <strong>go-bots 自描述文档</strong>
          </div>
          <div className="row-desc mono">{docsDir}</div>
        </div>
        <div className="split-list-body">
          {files.map(file => (
            <button
              key={file}
              type="button"
              className={`list-item ${selected === file ? 'active' : ''}`}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
              onClick={() => setSelected(file)}
            >
              <FileText size={14} />
              <span className="mono">{file}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="split-detail">
        <div className="split-detail-header">
          <strong className="mono">{selected}</strong>
          <span className="badge">供用户与 Bot 自行阅读</span>
        </div>
        <div className="split-detail-body">
          <div className="markdown-body" style={{ maxWidth: 820 }}>
            <Markdown remarkPlugins={[remarkGfm]}>{content}</Markdown>
          </div>
        </div>
      </div>
    </div>
  )
}
