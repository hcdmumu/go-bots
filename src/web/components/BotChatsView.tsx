import { useEffect, useState } from 'react'
import { Copy, ExternalLink, MessageSquare, RefreshCw, Search, Square, Terminal } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { BotSessionRecord, SessionDetailView } from '../../shared/types.ts'
import { api } from '../api.ts'

interface Props {
  botId: string
  refreshTick: number
}

function statusBadge(status: BotSessionRecord['status']) {
  switch (status) {
    case 'running':
      return <span className="badge accent">运行中</span>
    case 'completed':
      return <span className="badge green">已完成</span>
    case 'failed':
      return <span className="badge red">失败</span>
    case 'stopped':
      return <span className="badge amber">已停止</span>
    default:
      return <span className="badge">空闲</span>
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function BotChatsView({ botId, refreshTick }: Props) {
  const [sessions, setSessions] = useState<BotSessionRecord[]>([])
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionDetailView | null>(null)
  const [viewMode, setViewMode] = useState<'turns' | 'native'>('turns')
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)

  useEffect(() => {
    let active = true
    api
      .listSessions(botId, { search, status: statusFilter })
      .then(list => {
        if (!active) return
        setSessions(list)
        setSelectedId(prev => (prev && list.some(s => s.id === prev) ? prev : (list[0]?.id ?? null)))
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [botId, search, statusFilter, refreshTick])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    let active = true
    setLoadingDetail(true)
    api
      .getSessionDetail(selectedId)
      .then(data => {
        if (active) setDetail(data)
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingDetail(false)
      })
    return () => {
      active = false
    }
  }, [selectedId, refreshTick])

  const stopRunning = async () => {
    if (!selectedId) return
    await api.stopSession(selectedId)
    const updated = await api.getSessionDetail(selectedId)
    setDetail(updated)
  }

  const copyCommand = async (cmd: string) => {
    await navigator.clipboard.writeText(cmd)
    setCopiedCmd(true)
    setTimeout(() => setCopiedCmd(false), 1800)
  }

  return (
    <div className="split-view">
      {/* Left list of all sessions under this bot */}
      <div className="split-list">
        <div className="split-list-header">
          <div style={{ position: 'relative' }}>
            <Search
              size={14}
              style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-dim)', pointerEvents: 'none' }}
            />
            <input
              className="input"
              style={{ width: '100%', paddingLeft: 30 }}
              placeholder="搜索会话标题、群名或 Session ID"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            {(['all', 'running', 'completed', 'failed'] as const).map(item => (
              <button
                key={item}
                type="button"
                className={`btn btn-sm ${statusFilter === item ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setStatusFilter(item)}
              >
                {item === 'all' ? '全部' : item === 'running' ? '运行中' : item === 'completed' ? '已完成' : '失败'}
              </button>
            ))}
          </div>
        </div>

        <div className="split-list-body">
          {sessions.length === 0 ? (
            <div className="empty-state">
              <MessageSquare size={24} />
              <div>这个 Bot 还没有会话记录</div>
              <div style={{ fontSize: 12 }}>在飞书私聊或群里 @ 机器人后，所有会话会显示在这里。</div>
            </div>
          ) : (
            sessions.map(session => (
              <button
                key={session.id}
                type="button"
                className={`list-item ${selectedId === session.id ? 'active' : ''}`}
                onClick={() => setSelectedId(session.id)}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {session.title}
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--text-dim)', flexShrink: 0 }}>
                    {formatTime(session.updatedAt)}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--text-muted)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {session.lastMessagePreview || '无内容'}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                  {statusBadge(session.status)}
                  <span className="badge">{session.harness}</span>
                  {session.bound && <span className="badge amber">绑定会话</span>}
                  <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                    {session.chatName} · {session.turnCount} 轮
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* Right detail pane */}
      <div className="split-detail">
        {!detail ? (
          <div className="empty-state">
            <MessageSquare size={28} />
            <div>从左侧选择一个会话查看完整对话与工具调用历史</div>
          </div>
        ) : (
          <>
            <div className="split-detail-header">
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong>{detail.session.title}</strong>
                  {statusBadge(detail.session.status)}
                  <span className="badge">{detail.session.harness}</span>
                  {detail.session.model && <span className="badge mono">{detail.session.model}</span>}
                </div>
                <div className="row-desc mono" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <span>来源: {detail.session.chatName}</span>
                  <span>目录: {detail.session.directory}</span>
                  {detail.session.nativeSessionId && <span>Native ID: {detail.session.nativeSessionId}</span>}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className={`btn btn-sm ${viewMode === 'turns' ? 'btn-primary' : ''}`}
                  onClick={() => setViewMode('turns')}
                >
                  飞书对话 ({detail.turns.length})
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${viewMode === 'native' ? 'btn-primary' : ''}`}
                  onClick={() => setViewMode('native')}
                >
                  原生 Transcript ({detail.nativeHistory?.messages.length ?? 0})
                </button>
                {detail.session.status === 'running' && (
                  <button type="button" className="btn btn-danger btn-sm" onClick={stopRunning}>
                    <Square size={12} /> 停止
                  </button>
                )}
                {detail.nativeHistory?.nativeUrl && (
                  <a className="btn btn-sm" href={detail.nativeHistory.nativeUrl}>
                    <ExternalLink size={12} /> 原生打开
                  </a>
                )}
                {detail.nativeHistory?.resumeCommand && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => copyCommand(detail.nativeHistory!.resumeCommand!)}
                  >
                    {copiedCmd ? <Copy size={12} /> : <Terminal size={12} />}
                    {copiedCmd ? '已复制续跑命令' : '复制续跑命令'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => selectedId && api.getSessionDetail(selectedId).then(setDetail)}
                  disabled={loadingDetail}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </div>

            <div className="split-detail-body">
              {detail.session.lastError && <div className="banner error" style={{ marginBottom: 12 }}>{detail.session.lastError}</div>}

              {viewMode === 'turns' ? (
                <div className="transcript">
                  {detail.turns.map(turn => (
                    <div key={turn.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div className="msg-card user">
                        <div className="msg-head">
                          <span>{turn.senderName || turn.senderOpenId}</span>
                          <span>{formatTime(turn.startedAt)}</span>
                        </div>
                        <div className="markdown-body">
                          <Markdown remarkPlugins={[remarkGfm]}>{turn.userText}</Markdown>
                        </div>
                      </div>

                      {(turn.assistantText || turn.error || turn.status === 'running') && (
                        <div className="msg-card">
                          <div className="msg-head">
                            <span>Bot 回复 ({turn.status})</span>
                            {turn.completedAt && <span>{formatTime(turn.completedAt)}</span>}
                          </div>
                          {turn.error ? (
                            <div style={{ color: '#fca5a5' }}>{turn.error}</div>
                          ) : turn.assistantText ? (
                            <div className="markdown-body">
                              <Markdown remarkPlugins={[remarkGfm]}>{turn.assistantText}</Markdown>
                            </div>
                          ) : (
                            <div style={{ color: 'var(--text-muted)' }}>正在执行中…</div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="transcript">
                  {detail.nativeHistory?.error && (
                    <div className="banner warn">无法读取原生 Transcript：{detail.nativeHistory.error}</div>
                  )}
                  {detail.nativeHistory?.messages.length ? (
                    detail.nativeHistory.messages.map((msg, idx) => (
                      <div
                        key={idx}
                        className={`msg-card ${msg.tool ? 'tool' : msg.role === 'user' ? 'user' : ''}`}
                      >
                        <div className="msg-head">
                          <span>{msg.tool ? `Tool: ${msg.tool}` : msg.role}</span>
                          {msg.exitCode !== undefined && <span>exit={msg.exitCode}</span>}
                        </div>
                        {msg.tool ? (
                          <>
                            <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{msg.text}</pre>
                            {msg.output && (
                              <pre
                                style={{
                                  margin: '8px 0 0',
                                  paddingTop: 8,
                                  borderTop: '1px solid var(--border)',
                                  color: 'var(--text-muted)',
                                  whiteSpace: 'pre-wrap',
                                }}
                              >
                                {msg.output}
                              </pre>
                            )}
                          </>
                        ) : (
                          <div className="markdown-body">
                            <Markdown remarkPlugins={[remarkGfm]}>{msg.text}</Markdown>
                          </div>
                        )}
                      </div>
                    ))
                  ) : (
                    <div style={{ color: 'var(--text-muted)' }}>暂无原生会话记录。</div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
