import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, ScrollText, Search, Trash2 } from 'lucide-react'
import type { BotSummary, RuntimeLogEntry } from '../../shared/types.ts'
import { api, type ConnectorWithRuntime } from '../api.ts'
import { ConfirmModal } from './ConfirmModal.tsx'

interface Props {
  bots: BotSummary[]
  connectors: ConnectorWithRuntime[]
  logTick: number
}

function formatLogTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function levelBadge(level: RuntimeLogEntry['level']) {
  if (level === 'error') return <span className="badge red">ERROR</span>
  if (level === 'warn') return <span className="badge amber">WARN</span>
  return <span className="badge">INFO</span>
}

export function LogsView({ bots, connectors, logTick }: Props) {
  const [logs, setLogs] = useState<RuntimeLogEntry[]>([])
  const [retentionDays, setRetentionDays] = useState(7)
  const [level, setLevel] = useState<'all' | 'info' | 'warn' | 'error'>('all')
  const [botId, setBotId] = useState('')
  const [connectorId, setConnectorId] = useState('')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  const botNameById = new Map(bots.map(b => [b.config.id, b.config.name]))
  const connectorNameById = new Map(connectors.map(c => [c.id, c.name]))

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.listLogs({
        level,
        ...(botId ? { botId } : {}),
        ...(connectorId ? { connectorId } : {}),
        ...(search.trim() ? { search: search.trim() } : {}),
        limit: 300,
      })
      setLogs(res.logs)
      setRetentionDays(res.retentionDays)
    } finally {
      setLoading(false)
    }
  }, [level, botId, connectorId, search])

  useEffect(() => {
    void load()
  }, [load, logTick])

  const clearAll = async () => {
    await api.clearLogs()
    setConfirmClear(false)
    await load()
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <header className="topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ScrollText size={16} color="#818cf8" />
          <strong>全局运行日志</strong>
          <span className="badge">自动保留 {retentionDays} 天</span>
          <span className="badge">{logs.length} 条</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} /> 刷新
          </button>
          <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirmClear(true)}>
            <Trash2 size={13} /> 清空
          </button>
        </div>
      </header>

      {/* Filter bar */}
      <div
        style={{
          padding: '10px 20px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
          background: '#141416',
        }}
      >
        <div style={{ display: 'flex', gap: 4 }}>
          {(['all', 'info', 'warn', 'error'] as const).map(item => (
            <button
              key={item}
              type="button"
              className={`btn btn-sm ${level === item ? 'btn-primary' : ''}`}
              onClick={() => setLevel(item)}
            >
              {item === 'all' ? '全部' : item.toUpperCase()}
            </button>
          ))}
        </div>

        <select
          className="select"
          style={{ width: 'auto', minWidth: 140 }}
          value={botId}
          onChange={e => setBotId(e.target.value)}
        >
          <option value="">全部 Bot</option>
          {bots.map(b => (
            <option key={b.config.id} value={b.config.id}>
              {b.config.name}
            </option>
          ))}
        </select>

        <select
          className="select"
          style={{ width: 'auto', minWidth: 140 }}
          value={connectorId}
          onChange={e => setConnectorId(e.target.value)}
        >
          <option value="">全部飞书连接器</option>
          {connectors.map(c => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>

        <div style={{ position: 'relative', flex: 1, minWidth: 180 }}>
          <Search
            size={14}
            style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-dim)', pointerEvents: 'none' }}
          />
          <input
            className="input"
            style={{ width: '100%', paddingLeft: 30 }}
            placeholder="搜索日志关键词（如 user_not_allowed、会话 ID、错误原因）"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
      </div>

      {/* Log stream */}
      <div className="content-scroll" style={{ padding: '14px 20px 36px' }}>
        {logs.length === 0 ? (
          <div className="empty-state">
            <ScrollText size={28} />
            <div>当前筛选条件下暂无日志记录</div>
            <div style={{ fontSize: 12 }}>日志会自动记录飞书长连接、消息准入拦截原因、会话执行与异常，超过 7 天自动清理。</div>
          </div>
        ) : (
          <div className="group-card">
            {logs.map(entry => (
              <div
                key={entry.id}
                className="group-row"
                style={{
                  alignItems: 'flex-start',
                  padding: '9px 14px',
                  gap: 12,
                }}
              >
                <span className="mono" style={{ color: 'var(--text-dim)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {formatLogTime(entry.at)}
                </span>
                <div style={{ flexShrink: 0 }}>{levelBadge(entry.level)}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ wordBreak: 'break-word' }}>{entry.message}</div>
                  {(entry.botId || entry.connectorId || entry.sessionId) && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                      {entry.botId && (
                        <span className="badge">Bot: {botNameById.get(entry.botId) ?? entry.botId}</span>
                      )}
                      {entry.connectorId && (
                        <span className="badge">
                          飞书: {connectorNameById.get(entry.connectorId) ?? entry.connectorId}
                        </span>
                      )}
                      {entry.sessionId && <span className="badge mono">Session: {entry.sessionId.slice(0, 8)}</span>}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {confirmClear && (
        <ConfirmModal
          title="清空全局日志"
          confirmText="确认清空"
          danger
          description="确定清空当前所有全局运行日志吗？此操作不可恢复。"
          onCancel={() => setConfirmClear(false)}
          onConfirm={clearAll}
        />
      )}
    </div>
  )
}
