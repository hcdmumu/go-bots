import { useCallback, useEffect, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { BotSessionRecord, SessionDetailView } from '../../shared/types.ts'
import { api } from '../api.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { FloatingToast, type ToastNotice } from './FloatingToast.tsx'

interface Props {
  botId: string
  refreshTick: number
}

const PAGE_SIZE = 15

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
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionDetailView | null>(null)
  const [viewMode, setViewMode] = useState<'turns' | 'native'>('turns')
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [loadingNative, setLoadingNative] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<BotSessionRecord | null>(null)
  const [notice, setNotice] = useState<ToastNotice | null>(null)
  const [copiedCmd, setCopiedCmd] = useState(false)
  const [resyncing, setResyncing] = useState(false)

  // Reset to page 1 when bot, search, or status filter changes.
  useEffect(() => {
    setPage(1)
  }, [botId, search, statusFilter])

  const loadPage = useCallback(async () => {
    const res = await api.listSessions(botId, {
      search,
      status: statusFilter,
      page,
      pageSize: PAGE_SIZE,
    })
    setSessions(res.sessions)
    setTotal(res.total)
    setTotalPages(res.totalPages)
    if (res.page !== page) setPage(res.page)
    setSelectedId(prev => (prev && res.sessions.some(s => s.id === prev) ? prev : (res.sessions[0]?.id ?? null)))
  }, [botId, search, statusFilter, page])

  useEffect(() => {
    void loadPage().catch(() => {})
  }, [loadPage, refreshTick])

  // Fast path: load local SQLite turns immediately (< 5ms) without blocking on native CLI transcript preview.
  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    let active = true
    setLoadingDetail(true)
    api
      .getSessionDetail(selectedId, { includeNative: false })
      .then(data => {
        if (!active) return
        setDetail(prev =>
          prev && prev.session.id === data.session.id && prev.nativeHistory
            ? { ...data, nativeHistory: prev.nativeHistory }
            : data,
        )
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingDetail(false)
      })
    return () => {
      active = false
    }
  }, [selectedId, refreshTick])

  // Lazy path: only fetch native CLI transcript when the user opens the "原生 Transcript" tab.
  useEffect(() => {
    if (!selectedId || viewMode !== 'native') return
    let active = true
    setLoadingNative(true)
    api
      .getSessionDetail(selectedId, { includeNative: true })
      .then(data => {
        if (active) setDetail(data)
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingNative(false)
      })
    return () => {
      active = false
    }
  }, [selectedId, viewMode, refreshTick])

  const stopRunning = async () => {
    if (!selectedId) return
    await api.stopSession(selectedId)
    const updated = await api.getSessionDetail(selectedId, { includeNative: viewMode === 'native' })
    setDetail(updated)
  }

  const resyncContext = async () => {
    if (!selectedId || resyncing) return
    setResyncing(true)
    try {
      await api.resyncSessionContext(selectedId)
      setNotice({
        id: Date.now(),
        kind: 'success',
        text: '已标记重新同步：下一条消息将自动重注完整 Bot 规则、SOUL.md 与 MEMORY.md。',
      })
    } catch (error) {
      setNotice({
        id: Date.now(),
        kind: 'error',
        text: `重新同步失败：${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      setResyncing(false)
    }
  }

  const executeDeleteSession = async (session: BotSessionRecord, deleteNative: boolean) => {
    const res = await api.deleteSession(session.id, { deleteNative })
    setConfirmDelete(null)
    if (selectedId === session.id) {
      setSelectedId(null)
      setDetail(null)
    }
    if (deleteNative) {
      if (res.nativeDeleted) {
        setNotice({ id: Date.now(), kind: 'success', text: `已删除会话记录及本机原生会话文件（共 ${res.deletedPaths.length} 项）。` })
      } else if (res.warning) {
        setNotice({ id: Date.now(), kind: 'warn', text: `已删除会话记录，但本机文件提示：${res.warning}` })
      }
    } else {
      setNotice({ id: Date.now(), kind: 'success', text: `已删除会话「${session.title}」。` })
    }
    await loadPage()
  }

  const copyCommand = async (cmd: string) => {
    await navigator.clipboard.writeText(cmd)
    setCopiedCmd(true)
    setTimeout(() => setCopiedCmd(false), 1800)
  }

  return (
    <div className="split-view">
      <FloatingToast notice={notice} onClose={() => setNotice(null)} />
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
              <div
                key={session.id}
                role="button"
                tabIndex={0}
                className={`list-item ${selectedId === session.id ? 'active' : ''}`}
                onClick={() => setSelectedId(session.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelectedId(session.id)
                  }
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {session.title}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>{formatTime(session.updatedAt)}</span>
                    {!session.bound && (
                      <button
                        type="button"
                        title="删除会话"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 4px', color: 'var(--text-dim)' }}
                        onClick={e => {
                          e.stopPropagation()
                          setConfirmDelete(session)
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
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
              </div>
            ))
          )}
        </div>

        {/* Pagination footer */}
        <div
          style={{
            padding: '8px 10px',
            borderTop: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            fontSize: 12,
            color: 'var(--text-muted)',
          }}
        >
          <button
            type="button"
            className="btn btn-sm"
            disabled={page <= 1}
            onClick={() => setPage(p => Math.max(1, p - 1))}
          >
            <ChevronLeft size={13} /> 上一页
          </button>
          <span>
            {page} / {totalPages} 页（共 {total} 条）
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={page >= totalPages}
            onClick={() => setPage(p => Math.min(totalPages, p + 1))}
          >
            下一页 <ChevronRight size={13} />
          </button>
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
                  {detail.session.bound && <span className="badge amber">绑定会话</span>}
                  {detail.session.model && <span className="badge mono">{detail.session.model}</span>}
                </div>
                <div className="row-desc mono" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <span>来源: {detail.session.chatName}</span>
                  <span>目录: {detail.session.directory}</span>
                  {detail.session.nativeSessionId && <span>Native ID: {detail.session.nativeSessionId}</span>}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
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
                  原生 Transcript
                  {detail.nativeHistory ? ` (${detail.nativeHistory.messages.length})` : ''}
                </button>
                {detail.session.status === 'running' && (
                  <button type="button" className="btn btn-danger btn-sm" onClick={stopRunning}>
                    <Square size={12} /> 停止
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  title="清空该会话的指令同步缓存，下一轮自动重注完整 Bot 规则、SOUL.md 和 MEMORY.md"
                  onClick={resyncContext}
                  disabled={resyncing}
                >
                  <RotateCcw size={12} />
                  {resyncing ? '同步中...' : '重新同步上下文'}
                </button>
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
                {!detail.session.bound && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirmDelete(detail.session)}
                  >
                    <Trash2 size={12} /> 删除
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    selectedId && api.getSessionDetail(selectedId, { includeNative: viewMode === 'native' }).then(setDetail)
                  }
                  disabled={loadingDetail || loadingNative}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </div>

            <div className="split-detail-body">
              {detail.session.lastError && (
                <div className="banner error" style={{ marginBottom: 12 }}>
                  {detail.session.lastError}
                </div>
              )}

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
                  {loadingNative && !detail.nativeHistory && (
                    <div className="empty-state" style={{ padding: 28 }}>
                      <div>正在加载原生 Transcript…</div>
                    </div>
                  )}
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
                  ) : !loadingNative ? (
                    <div style={{ color: 'var(--text-muted)' }}>暂无原生会话记录。</div>
                  ) : null}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {confirmDelete && (
        <ConfirmModal
          title="删除会话"
          confirmText="确认删除"
          danger
          description={
            <>
              确定删除会话 <strong>「{confirmDelete.title}」</strong> 的记录吗？
              {confirmDelete.status === 'running' && (
                <div style={{ marginTop: 6, color: '#fcd34d', fontSize: 12.5 }}>
                  该会话当前正在运行中，删除前会自动停止当前轮次。
                </div>
              )}
            </>
          }
          checkbox={
            confirmDelete.nativeSessionId
              ? {
                  label: '同时删除本机原生会话文件',
                  hint: confirmDelete.bound
                    ? `⚠️ 这是一个绑定会话（${confirmDelete.harness}: ${confirmDelete.nativeSessionId}），勾选后将永久删除本机对应会话文件且不可恢复！`
                    : `将一并删除本机 ${confirmDelete.harness} 原生会话文件（${confirmDelete.nativeSessionId}），删除后不可恢复。`,
                  defaultChecked: false,
                }
              : undefined
          }
          onCancel={() => setConfirmDelete(null)}
          onConfirm={deleteNative => executeDeleteSession(confirmDelete, deleteNative)}
        />
      )}
    </div>
  )
}
