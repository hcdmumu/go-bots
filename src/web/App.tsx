import { useCallback, useEffect, useState } from 'react'
import { BookOpen, Bot, FolderOpen, MessageSquare, Plug, Plus, ScrollText, Settings } from 'lucide-react'
import type { BotSummary, CreateBotInput, UpdateBotInput } from '../shared/types.ts'
import { api, subscribeEvents, type ConnectorWithRuntime, type MetaResponse } from './api.ts'
import { BotChatsView } from './components/BotChatsView.tsx'
import { BotFilesView } from './components/BotFilesView.tsx'
import { BotSettingsView } from './components/BotSettingsView.tsx'
import { CreateBotModal } from './components/CreateBotModal.tsx'
import { DocsView } from './components/DocsView.tsx'
import { FeishuConnectorsView } from './components/FeishuConnectorsView.tsx'
import { LogsView } from './components/LogsView.tsx'

type NavMode = 'bot' | 'connectors' | 'logs' | 'docs'
type BotTab = 'settings' | 'chats' | 'files'

export function App() {
  const [meta, setMeta] = useState<MetaResponse | null>(null)
  const [bots, setBots] = useState<BotSummary[]>([])
  const [connectors, setConnectors] = useState<ConnectorWithRuntime[]>([])
  const [navMode, setNavMode] = useState<NavMode>('bot')
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  const [botTab, setBotTab] = useState<BotTab>('chats')
  const [fileToOpen, setFileToOpen] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)
  const [logTick, setLogTick] = useState(0)

  const refreshBots = useCallback(async () => {
    const list = await api.listBots()
    setBots(list)
    setSelectedBotId(prev => (prev && list.some(b => b.config.id === prev) ? prev : (list[0]?.config.id ?? null)))
  }, [])

  const refreshConnectors = useCallback(async () => {
    const list = await api.listConnectors()
    setConnectors(list)
  }, [])

  useEffect(() => {
    api.getMeta().then(setMeta).catch(() => {})
    void refreshBots()
    void refreshConnectors()

    const unsubscribe = subscribeEvents(type => {
      if (type === 'bots_changed') void refreshBots()
      if (type === 'connectors_changed') void refreshConnectors()
      if (type === 'session_updated') {
        void refreshBots()
        setRefreshTick(t => t + 1)
      }
      if (type === 'log') {
        setLogTick(t => t + 1)
      }
    })
    return unsubscribe
  }, [refreshBots, refreshConnectors])

  const selectedBot = bots.find(b => b.config.id === selectedBotId) ?? null

  const handleCreateBot = async (input: CreateBotInput) => {
    const created = await api.createBot(input)
    await refreshBots()
    setSelectedBotId(created.config.id)
    setNavMode('bot')
    setBotTab('settings')
  }

  const handleUpdateBot = async (id: string, patch: UpdateBotInput) => {
    await api.updateBot(id, patch)
    await refreshBots()
  }

  const handleDeleteBot = async (id: string) => {
    await api.deleteBot(id)
    await refreshBots()
  }

  const openBotFile = (relPath: string) => {
    setFileToOpen(relPath)
    setBotTab('files')
  }

  const readyConnectors = connectors.filter(c => c.runtime.state === 'ready').length

  return (
    <div className="app-shell">
      {/* Left Sidebar */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-title">
            <Bot size={18} color="#818cf8" />
            <span>go-bots</span>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} /> 新建
          </button>
        </div>

        <div className="sidebar-section-header">
          <span>Bots ({bots.length})</span>
        </div>

        <div className="sidebar-bots">
          {bots.length === 0 ? (
            <div style={{ padding: '14px 10px', color: 'var(--text-dim)', fontSize: 12 }}>
              暂无本地 Bot，点击右上角「新建」创建你的第一个 Bot。
            </div>
          ) : (
            bots.map(item => {
              const isSelected = navMode === 'bot' && selectedBotId === item.config.id
              return (
                <button
                  key={item.config.id}
                  type="button"
                  className={`bot-nav-item ${isSelected ? 'active' : ''}`}
                  onClick={() => {
                    if (selectedBotId !== item.config.id || navMode !== 'bot') {
                      setBotTab('chats')
                    }
                    setSelectedBotId(item.config.id)
                    setNavMode('bot')
                  }}
                >
                  <div className="bot-avatar">{item.config.avatar}</div>
                  <div className="bot-nav-meta">
                    <div className="bot-nav-name">{item.config.name}</div>
                    <div className="bot-nav-sub">
                      <span>{item.config.harness.provider}</span>
                      <span>·</span>
                      <span>{item.sessionCount} 会话</span>
                    </div>
                  </div>
                  <span
                    className={`status-dot ${item.config.active ? (item.runningSessions > 0 ? 'amber' : 'green') : 'muted'}`}
                    title={item.config.active ? '激活中' : '已暂停'}
                  />
                </button>
              )
            })
          )}
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className={`footer-nav-btn ${navMode === 'connectors' ? 'active' : ''}`}
            onClick={() => setNavMode('connectors')}
          >
            <span className="footer-nav-left">
              <Plug size={15} />
              <span>飞书机器人</span>
            </span>
            <span className={`badge ${readyConnectors > 0 ? 'green' : ''}`}>
              {readyConnectors}/{connectors.length}
            </span>
          </button>

          <button
            type="button"
            className={`footer-nav-btn ${navMode === 'logs' ? 'active' : ''}`}
            onClick={() => setNavMode('logs')}
          >
            <span className="footer-nav-left">
              <ScrollText size={15} />
              <span>全局日志</span>
            </span>
            <span className="badge">7天</span>
          </button>

          <button
            type="button"
            className={`footer-nav-btn ${navMode === 'docs' ? 'active' : ''}`}
            onClick={() => setNavMode('docs')}
          >
            <span className="footer-nav-left">
              <BookOpen size={15} />
              <span>使用文档 (docs)</span>
            </span>
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="main-pane">
        {navMode === 'connectors' && meta && (
          <FeishuConnectorsView
            connectors={connectors}
            larkCli={meta.larkCli}
            guide={meta.feishuGuide}
            onChanged={refreshConnectors}
          />
        )}

        {navMode === 'logs' && <LogsView bots={bots} connectors={connectors} logTick={logTick} />}

        {navMode === 'docs' && <DocsView />}

        {navMode === 'bot' && (
          <>
            {selectedBot ? (
              <>
                <header className="topbar">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 18 }}>{selectedBot.config.avatar}</span>
                    <strong>{selectedBot.config.name}</strong>
                    <span className={`badge ${selectedBot.config.active ? 'green' : ''}`}>
                      {selectedBot.config.active ? 'Active' : 'Paused'}
                    </span>
                    <span className="badge">{selectedBot.config.permissionMode}</span>
                  </div>

                  <nav className="topbar-tabs">
                    <button
                      type="button"
                      className={`tab-btn ${botTab === 'chats' ? 'active' : ''}`}
                      onClick={() => setBotTab('chats')}
                    >
                      <MessageSquare size={14} /> Chats ({selectedBot.sessionCount})
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${botTab === 'settings' ? 'active' : ''}`}
                      onClick={() => setBotTab('settings')}
                    >
                      <Settings size={14} /> Settings
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${botTab === 'files' ? 'active' : ''}`}
                      onClick={() => setBotTab('files')}
                    >
                      <FolderOpen size={14} /> Files
                    </button>
                  </nav>
                </header>

                {botTab === 'settings' && meta && (
                  <BotSettingsView
                    summary={selectedBot}
                    harnesses={meta.harnesses}
                    connectors={connectors}
                    onUpdate={handleUpdateBot}
                    onDelete={handleDeleteBot}
                    onOpenFile={openBotFile}
                    onOpenConnectors={() => setNavMode('connectors')}
                  />
                )}

                {botTab === 'chats' && <BotChatsView botId={selectedBot.config.id} refreshTick={refreshTick} />}

                {botTab === 'files' && (
                  <BotFilesView
                    botId={selectedBot.config.id}
                    botSlug={selectedBot.config.slug}
                    workspaceDir={selectedBot.workspaceDir}
                    initialFile={fileToOpen}
                    onFilesChanged={() => void refreshBots()}
                  />
                )}
              </>
            ) : (
              <div className="empty-state">
                <Bot size={40} color="#818cf8" />
                <h3 style={{ margin: 0, color: 'var(--text)' }}>欢迎使用 go-bots</h3>
                <div style={{ maxWidth: 420 }}>
                  轻量、无冗余评估的本地多 Bot 管理平台：每个 Bot 拥有独立的 <code>SOUL.md</code> / <code>MEMORY.md</code>{' '}
                  文件夹，支持 Antigravity、Codex、Claude Code、DSH 与飞书机器人快速接入。
                </div>
                <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
                  <button type="button" className="btn btn-primary" onClick={() => setCreateOpen(true)}>
                    <Plus size={14} /> 创建第一个 Bot
                  </button>
                  <button type="button" className="btn" onClick={() => setNavMode('connectors')}>
                    <Plug size={14} /> 连接飞书机器人
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </main>

      {createOpen && meta && (
        <CreateBotModal
          harnesses={meta.harnesses}
          onClose={() => setCreateOpen(false)}
          onCreate={handleCreateBot}
        />
      )}
    </div>
  )
}
