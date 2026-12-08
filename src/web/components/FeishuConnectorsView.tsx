import { useState } from 'react'
import {
  Check,
  Copy,
  ExternalLink,
  Plug,
  Radio,
  Square,
  Terminal,
  Trash2,
  Users,
} from 'lucide-react'
import type { FeishuChatItem } from '../../shared/types.ts'
import { api, type ConnectorWithRuntime, type FeishuGuideData } from '../api.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { FloatingToast, type ToastNotice } from './FloatingToast.tsx'

interface Props {
  connectors: ConnectorWithRuntime[]
  larkCli: { available: boolean; path?: string }
  guide: FeishuGuideData
  onChanged: () => Promise<void>
}

function runtimeBadge(state: ConnectorWithRuntime['runtime']['state']) {
  switch (state) {
    case 'ready':
      return <span className="badge green">长连接监听中</span>
    case 'setup-listening':
      return <span className="badge accent">临时长连接就绪</span>
    case 'starting':
      return <span className="badge amber">连接中…</span>
    case 'error':
      return <span className="badge red">异常</span>
    default:
      return <span className="badge">空闲</span>
  }
}

export function FeishuConnectorsView({ connectors, larkCli, guide, onChanged }: Props) {
  const [mode, setMode] = useState<'wizard' | 'import'>('wizard')
  const [name, setName] = useState('')
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [brand, setBrand] = useState<'feishu' | 'lark'>('feishu')
  const [importCli, setImportCli] = useState('')
  const [importName, setImportName] = useState('')

  const [busy, setBusy] = useState(false)
  const [copiedJson, setCopiedJson] = useState(false)
  const [notice, setNotice] = useState<ToastNotice | null>(null)
  const [chatsByConnector, setChatsByConnector] = useState<Record<string, FeishuChatItem[]>>({})
  const [confirmDeleteConnector, setConfirmDeleteConnector] = useState<ConnectorWithRuntime | null>(null)

  const copyPermissionsJson = async () => {
    await navigator.clipboard.writeText(guide.batchImportJson)
    setCopiedJson(true)
    setTimeout(() => setCopiedJson(false), 2000)
  }

  const createManaged = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const created = await api.createManagedConnector({
        name: name.trim(),
        appId: appId.trim(),
        appSecret: appSecret.trim(),
        brand,
      })
      setName('')
      setAppId('')
      setAppSecret('')
      await onChanged()
      setNotice({
        id: Date.now(),
        kind: 'success',
        text: `已成功接入飞书机器人 ${created.name} (${created.appId})！如果是新建应用，请点击下方卡片的「开启临时长连接」，再去飞书后台保存长连接并发布应用。`,
      })
    } catch (err) {
      setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const submitImport = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const created = await api.importExistingConnector({
        name: importName.trim() || undefined,
        cli: importCli.trim(),
      })
      setImportCli('')
      setImportName('')
      await onChanged()
      setNotice({ id: Date.now(), kind: 'success', text: `已导入本地飞书机器人 ${created.name} (${created.appId})。` })
    } catch (err) {
      setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const toggleSetupListen = async (connector: ConnectorWithRuntime) => {
    setNotice(null)
    try {
      if (connector.runtime.state === 'setup-listening') {
        await api.stopSetupListener(connector.id)
      } else {
        await api.startSetupListener(connector.id)
      }
      await onChanged()
    } catch (err) {
      setNotice({ id: Date.now(), kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  const loadChats = async (connectorId: string) => {
    setNotice(null)
    try {
      const chats = await api.fetchConnectorChats(connectorId)
      setChatsByConnector(prev => ({ ...prev, [connectorId]: chats }))
      if (chats.length === 0) {
        setNotice({ id: Date.now(), kind: 'success', text: '接口验证通过，但该机器人尚未加入任何群聊。请在飞书群里添加该机器人。' })
      }
    } catch (err) {
      setNotice({ id: Date.now(), kind: 'error', text: `拉取群聊失败：${err instanceof Error ? err.message : String(err)}` })
    }
  }

  return (
    <div className="content-scroll">
      <FloatingToast notice={notice} onClose={() => setNotice(null)} />
      <div className="settings-container">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>飞书机器人连接器</h2>
            <div className="row-desc">
              一个飞书机器人可绑定到多个本地 Bot，由服务统一维护单条长连接并按各 Bot 的接收范围自动分流。
            </div>
          </div>
          <span className={`badge ${larkCli.available ? 'green' : 'red'}`}>
            lark-cli: {larkCli.available ? '已就绪' : '未安装'}
          </span>
        </div>

        {!larkCli.available && (
          <div className="banner error">
            本机未检测到 <code>lark-cli</code>，请先在终端执行 <code>npm install -g @larksuite/cli</code> 后刷新页面。
          </div>
        )}

        {/* Existing Connectors */}
        <div>
          <div className="section-label">已接入的飞书机器人 ({connectors.length})</div>
          <div className="group-card">
            {connectors.length === 0 ? (
              <div className="group-row">
                <div className="row-desc">还没有接入任何飞书机器人，使用下方极简向导 1 分钟完成配置。</div>
              </div>
            ) : (
              connectors.map(connector => {
                const isSetup = connector.runtime.state === 'setup-listening'
                const chats = chatsByConnector[connector.id]
                return (
                  <div key={connector.id} className="group-row stack">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                      <div className="row-left">
                        <Plug size={16} className="row-icon" />
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <strong>{connector.name}</strong>
                            {runtimeBadge(connector.runtime.state)}
                            <span className="badge mono">{connector.appId}</span>
                            <span className="badge">已绑定激活 Bot: {connector.runtime.boundActiveBots}</span>
                          </div>
                          <div className="row-desc">{connector.runtime.detail}</div>
                          <div className="row-desc mono">
                            Bot OpenID: {connector.botOpenId} · CLI: {connector.cli}
                          </div>
                          <div className="row-desc" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                            <span>
                              默认 Owner：
                              {connector.defaultOwnerOpenId ? (
                                <strong className="mono">
                                  {connector.defaultOwnerName
                                    ? `${connector.defaultOwnerName} (${connector.defaultOwnerOpenId})`
                                    : connector.defaultOwnerOpenId}
                                </strong>
                              ) : (
                                <span style={{ color: 'var(--text-dim)' }}>未认领（首次私聊机器人自动认主）</span>
                              )}
                            </span>
                            {connector.defaultOwnerOpenId && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={async () => {
                                  await api.updateConnectorOwner(connector.id, null, null)
                                  await onChanged()
                                }}
                              >
                                清除
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <button
                          type="button"
                          className={`btn btn-sm ${isSetup ? 'btn-primary' : ''}`}
                          onClick={() => toggleSetupListen(connector)}
                        >
                          {isSetup ? <Square size={12} /> : <Radio size={12} />}
                          {isSetup ? '停止临时长连接' : '开启临时长连接'}
                        </button>
                        <a
                          className="btn btn-sm"
                          href={`https://open.${connector.brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/page/scope-apply?clientID=${encodeURIComponent(connector.appId)}&scopes=${encodeURIComponent(guide.permissions.map(p => p.scope).join(','))}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ExternalLink size={12} /> 一键补齐权限
                        </a>
                        <button type="button" className="btn btn-sm" onClick={() => loadChats(connector.id)}>
                          <Users size={12} /> 验证群列表
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => setConfirmDeleteConnector(connector)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    {chats && chats.length > 0 && (
                      <div className="chip-list">
                        {chats.map(chat => (
                          <span key={chat.chatId} className="chip">
                            <span>{chat.name}</span>
                            <span className="mono" style={{ color: 'var(--text-dim)', fontSize: 11 }}>
                              {chat.chatId}
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* Add Connector Wizard */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <div className="section-label" style={{ margin: 0 }}>
              快速接入新的飞书机器人
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`btn btn-sm ${mode === 'wizard' ? 'btn-primary' : ''}`}
                onClick={() => setMode('wizard')}
              >
                极简新建向导（推荐）
              </button>
              <button
                type="button"
                className={`btn btn-sm ${mode === 'import' ? 'btn-primary' : ''}`}
                onClick={() => setMode('import')}
              >
                <Terminal size={12} /> 导入已有本地 CLI
              </button>
            </div>
          </div>

          {mode === 'wizard' ? (
            <div className="group-card">
              {/* Step 1 & 2: Guide + One-click permissions copy */}
              <div className="group-row stack">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <div>
                    <div className="row-title">步骤 1 & 2：创建飞书应用并一键导入权限</div>
                    <div className="row-desc">
                      打开飞书开发者后台 → 创建企业自建应用 → 开启「机器人」能力 → 权限管理 → 批量导入/导出权限，直接粘贴下方 JSON。
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <a
                      className="btn btn-sm"
                      href={guide.consoleUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <ExternalLink size={12} /> 打开飞书开放平台
                    </a>
                    <button type="button" className="btn btn-primary btn-sm" onClick={copyPermissionsJson}>
                      {copiedJson ? <Check size={12} /> : <Copy size={12} />}
                      {copiedJson ? '已复制权限 JSON' : '一键复制权限 JSON'}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  {guide.permissions.map(p => (
                    <div
                      key={p.scope}
                      style={{
                        padding: '6px 9px',
                        borderRadius: 6,
                        background: '#141416',
                        border: '1px solid var(--border)',
                        fontSize: 12,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span className="mono">{p.scope}</span>
                        <span className={`badge ${p.required ? 'green' : ''}`}>{p.required ? '必需' : '可选'}</span>
                      </div>
                      <div style={{ color: 'var(--text-muted)', fontSize: 11.5, marginTop: 2 }}>{p.summary}</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Step 3: App ID & Secret form */}
              <form className="group-row stack" onSubmit={createManaged}>
                <div>
                  <div className="row-title">步骤 3：填入 App ID 与 App Secret（自动完成本地隔离初始化）</div>
                  <div className="row-desc">
                    App Secret 仅通过 stdin 传给本地隔离的 lark-cli，不会以明文保存在 Bot 配置文件中。
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">机器人备注名称 *</label>
                    <input
                      className="input"
                      placeholder="例如：研发助手飞书机器人"
                      value={name}
                      onChange={e => setName(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">平台</label>
                    <select className="select" value={brand} onChange={e => setBrand(e.target.value as 'feishu' | 'lark')}>
                      <option value="feishu">飞书（国内版 Feishu）</option>
                      <option value="lark">Lark（国际版）</option>
                    </select>
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">App ID *</label>
                    <input
                      className="input mono"
                      placeholder="cli_xxxxxxxxxxxx"
                      value={appId}
                      onChange={e => setAppId(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">App Secret *</label>
                    <input
                      className="input mono"
                      type="password"
                      placeholder="填入后自动验证身份"
                      value={appSecret}
                      onChange={e => setAppSecret(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <span className="row-desc">
                    步骤 4：接入成功后，在上方列表点「开启临时长连接」，即可去飞书后台保存「使用长连接接收事件」并添加{' '}
                    <code>im.message.receive_v1</code> 后发布应用。
                  </span>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={busy || !larkCli.available || !name.trim() || !appId.trim() || !appSecret.trim()}
                  >
                    {busy ? '初始化并验证中…' : '初始化并验证连接'}
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <form className="group-card" onSubmit={submitImport}>
              <div className="group-row stack">
                <div>
                  <div className="row-title">复用本机已有的 lark-cli 包装脚本</div>
                  <div className="row-desc">
                    如果你之前在 go-superagent 创建过包装脚本（如 <code>~/.local/bin/lark-superagent-xxx</code>），直接粘贴绝对路径即可零配置导入。
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">包装脚本绝对路径 *</label>
                    <input
                      className="input mono"
                      placeholder="/Users/you/.local/bin/lark-superagent-feature"
                      value={importCli}
                      onChange={e => setImportCli(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">显示名称（可选）</label>
                    <input
                      className="input"
                      placeholder="留空则自动读取飞书应用名"
                      value={importName}
                      onChange={e => setImportName(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="submit" className="btn btn-primary" disabled={busy || !importCli.trim()}>
                    {busy ? '校验导入中…' : '校验并导入'}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>

      {confirmDeleteConnector && (
        <ConfirmModal
          title="移除飞书机器人"
          confirmText="确认移除"
          danger
          description={
            <>
              确定移除飞书机器人 <strong>「{confirmDeleteConnector.name}」</strong>（
              <code className="mono">{confirmDeleteConnector.appId}</code>）吗？绑定该机器人的 Bot 将自动解除连接。
            </>
          }
          onCancel={() => setConfirmDeleteConnector(null)}
          onConfirm={async () => {
            await api.deleteConnector(confirmDeleteConnector.id)
            setConfirmDeleteConnector(null)
            await onChanged()
          }}
        />
      )}
    </div>
  )
}
