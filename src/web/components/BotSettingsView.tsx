import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  AtSign,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Folder,
  History,
  KeyRound,
  Link2,
  Lock,
  MessageSquare,
  MessagesSquare,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Search,
  Shield,
  ShieldAlert,
  Smile,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import type {
  BotConfig,
  BotSummary,
  FeishuChatItem,
  FeishuMemberItem,
  HarnessDescriptor,
  HarnessModelCatalog,
  HarnessProvider,
  PermissionMode,
  UpdateBotInput,
} from '../../shared/types.ts'
import { api, type ConnectorWithRuntime } from '../api.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { FloatingToast, type ToastNotice } from './FloatingToast.tsx'

interface Props {
  summary: BotSummary
  harnesses: HarnessDescriptor[]
  connectors: ConnectorWithRuntime[]
  onUpdate: (id: string, patch: UpdateBotInput) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onOpenFile: (relPath: string) => void
  onOpenConnectors: () => void
}

export function BotSettingsView({
  summary,
  harnesses,
  connectors,
  onUpdate,
  onDelete,
  onOpenFile,
  onOpenConnectors,
}: Props) {
  const [draft, setDraft] = useState<BotConfig>(summary.config)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<ToastNotice | null>(null)
  const pushNotice = useCallback((kind: ToastNotice['kind'], text: string) => {
    setNotice({ id: Date.now(), kind, text })
  }, [])

  const [catalog, setCatalog] = useState<HarnessModelCatalog | null>(null)
  const [loadingModels, setLoadingModels] = useState(false)
  const [agyProjects, setAgyProjects] = useState<
    { id: string; label: string; workspaceDir: string; conversationCount: number }[]
  >([])
  const [validatingSession, setValidatingSession] = useState(false)

  const [feishuChats, setFeishuChats] = useState<FeishuChatItem[]>([])
  const [loadingChats, setLoadingChats] = useState(false)
  const [selectedMemberChatId, setSelectedMemberChatId] = useState('')
  const [chatMembers, setChatMembers] = useState<FeishuMemberItem[]>([])
  const [loadingMembers, setLoadingMembers] = useState(false)
  const [memberSearch, setMemberSearch] = useState('')

  const [selectedAddGroupChatId, setSelectedAddGroupChatId] = useState('')
  const [selectedAddGroupTrigger, setSelectedAddGroupTrigger] = useState<'mention' | 'all'>('mention')
  const [newOverrideChatId, setNewOverrideChatId] = useState('')
  const [newOverrideSessionId, setNewOverrideSessionId] = useState('')
  const [newOverrideSessionName, setNewOverrideSessionName] = useState('')
  const [validatingOverrideChatId, setValidatingOverrideChatId] = useState<string | null>(null)
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({})
  const [confirmDeleteBot, setConfirmDeleteBot] = useState(false)

  useEffect(() => {
    setDraft(summary.config)
    setDirty(false)
    setNotice(null)
    setFeishuChats([])
    setChatMembers([])
    setSelectedAddGroupChatId('')
    setNewOverrideChatId('')
  }, [summary.config.id, summary.config.updatedAt])

  const discoverModels = useCallback(async (provider: HarnessProvider, notifyResult = false) => {
    setLoadingModels(true)
    if (notifyResult) setNotice(null)
    try {
      const result = await api.discoverModels({ provider })
      setCatalog(result)
      if (notifyResult) {
        pushNotice('success', `已获取 ${result.models.length} 个可用模型。`)
      }
    } catch (err) {
      setCatalog(null)
      if (notifyResult) {
        pushNotice('error', `获取模型列表失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      setLoadingModels(false)
    }
  }, [pushNotice])

  // Auto-discover models whenever bot or selected harness changes.
  useEffect(() => {
    void discoverModels(draft.harness.provider, false)
    if (draft.harness.provider === 'antigravity') {
      api
        .listAntigravityProjects()
        .then(setAgyProjects)
        .catch(() => setAgyProjects([]))
    }
  }, [draft.harness.provider, discoverModels])

  const patchDraft = (updater: (prev: BotConfig) => BotConfig) => {
    setDraft(prev => updater(prev))
    setDirty(true)
    setNotice(null)
  }

  const saveAll = async () => {
    setSaving(true)
    setNotice(null)
    try {
      const syncedOverrides = Object.fromEntries(
        Object.entries(draft.sessionPolicy.chatOverrides).map(([chatId, target]) => [
          chatId.trim(),
          {
            harness: draft.harness.provider,
            sessionId: target.sessionId.trim(),
            ...(target.name?.trim() ? { name: target.name.trim() } : {}),
            ...(target.directory?.trim() ? { directory: target.directory.trim() } : {}),
          },
        ]),
      )
      const syncedSessionPolicy =
        draft.sessionPolicy.mode === 'bound' && draft.sessionPolicy.boundSession
          ? {
              mode: 'bound' as const,
              boundSession: {
                harness: draft.harness.provider,
                sessionId: draft.sessionPolicy.boundSession.sessionId.trim(),
                ...(draft.sessionPolicy.boundSession.name?.trim()
                  ? { name: draft.sessionPolicy.boundSession.name.trim() }
                  : {}),
                ...(draft.sessionPolicy.boundSession.directory?.trim()
                  ? { directory: draft.sessionPolicy.boundSession.directory.trim() }
                  : {}),
              },
              chatOverrides: syncedOverrides,
            }
          : {
              mode: 'isolated' as const,
              chatOverrides: syncedOverrides,
            }

      await onUpdate(draft.id, {
        name: draft.name,
        avatar: draft.avatar,
        description: draft.description,
        active: draft.active,
        harness: {
          provider: draft.harness.provider,
          ...(draft.harness.project?.trim() ? { project: draft.harness.project.trim() } : {}),
          ...(draft.harness.model?.trim() ? { model: draft.harness.model.trim() } : {}),
          ...(draft.harness.reasoningEffort?.trim() ? { reasoningEffort: draft.harness.reasoningEffort.trim() } : {}),
        },
        permissionMode: draft.permissionMode,
        guardrails: draft.guardrails,
        boundProject: draft.boundProject?.trim() ? draft.boundProject.trim() : null,
        sessionPolicy: syncedSessionPolicy,
        feishu: {
          ...draft.feishu,
          whoCanAsk: {
            mode: draft.feishu.whoCanAsk.mode,
            ownerOpenId: '',
            whitelist: draft.feishu.whoCanAsk.whitelist,
          },
        },
      })
      setDirty(false)
      pushNotice('success', '设置已保存并立即生效。')
    } catch (err) {
      pushNotice('error', err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const toggleActiveImmediately = async () => {
    const nextActive = !draft.active
    setDraft(prev => ({ ...prev, active: nextActive }))
    try {
      await onUpdate(draft.id, { active: nextActive })
      pushNotice('success', nextActive ? 'Bot 已激活。' : 'Bot 已暂停。')
    } catch (err) {
      pushNotice('error', err instanceof Error ? err.message : String(err))
    }
  }

  const verifyBoundSession = async () => {
    if (!draft.sessionPolicy.boundSession) return
    setValidatingSession(true)
    setNotice(null)
    try {
      const result = await api.validateBoundSession({
        harness: draft.harness.provider,
        sessionId: draft.sessionPolicy.boundSession.sessionId.trim(),
      })
      const shouldFillName = Boolean(result.title && !draft.sessionPolicy.boundSession.name?.trim())
      const shouldFillDir = Boolean(result.directory && result.directory !== draft.sessionPolicy.boundSession.directory)
      if (shouldFillName || shouldFillDir) {
        patchDraft(prev => ({
          ...prev,
          sessionPolicy: {
            ...prev.sessionPolicy,
            boundSession: prev.sessionPolicy.boundSession
              ? {
                  ...prev.sessionPolicy.boundSession,
                  ...(shouldFillName ? { name: result.title } : {}),
                  ...(result.directory ? { directory: result.directory } : {}),
                }
              : prev.sessionPolicy.boundSession,
          },
        }))
      }
      const extras = [
        shouldFillName && result.title ? `会话名称「${result.title}」` : '',
        result.directory ? `目录 ${result.directory}` : '',
      ]
        .filter(Boolean)
        .join('、')
      pushNotice('success', extras ? `校验通过，已自动探测${extras}（记得点击保存）。` : '已验证目标原生会话存在，可以续跑。')
    } catch (err) {
      pushNotice('error', `会话校验失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setValidatingSession(false)
    }
  }

  const verifyOverrideSession = async (chatId: string, sessionId: string) => {
    setValidatingOverrideChatId(chatId)
    setNotice(null)
    try {
      const result = await api.validateBoundSession({
        harness: draft.harness.provider,
        sessionId: sessionId.trim(),
      })
      const existing = draft.sessionPolicy.chatOverrides[chatId]
      const shouldFillName = Boolean(result.title && existing && !existing.name?.trim())
      const shouldFillDir = Boolean(result.directory && existing && result.directory !== existing.directory)
      if ((shouldFillName || shouldFillDir) && existing) {
        patchDraft(prev => ({
          ...prev,
          sessionPolicy: {
            ...prev.sessionPolicy,
            chatOverrides: {
              ...prev.sessionPolicy.chatOverrides,
              [chatId]: {
                ...prev.sessionPolicy.chatOverrides[chatId]!,
                ...(shouldFillName ? { name: result.title } : {}),
                ...(result.directory ? { directory: result.directory } : {}),
              },
            },
          },
        }))
      }
      const extras = [
        shouldFillName && result.title ? `会话名称「${result.title}」` : '',
        result.directory ? `目录 ${result.directory}` : '',
      ]
        .filter(Boolean)
        .join('、')
      pushNotice('success', extras ? `群 ${chatId} 校验通过，已自动探测${extras}（记得点击保存）。` : `群 ${chatId} 绑定的原生会话校验通过。`)
    } catch (err) {
      pushNotice('error', `群绑定会话校验失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setValidatingOverrideChatId(null)
    }
  }

  const addGroupSessionOverride = () => {
    const chatId = newOverrideChatId.trim()
    const sessionId = newOverrideSessionId.trim()
    const name = newOverrideSessionName.trim()
    if (!chatId || !sessionId) {
      pushNotice('error', '请先选择飞书群并填写要绑定的原生 Session ID。')
      return
    }
    patchDraft(prev => ({
      ...prev,
      sessionPolicy: {
        ...prev.sessionPolicy,
        chatOverrides: {
          ...prev.sessionPolicy.chatOverrides,
          [chatId]: {
            harness: prev.harness.provider,
            sessionId,
            ...(name ? { name } : {}),
          },
        },
      },
    }))
    setNewOverrideChatId('')
    setNewOverrideSessionId('')
    setNewOverrideSessionName('')
  }

  const fetchChats = useCallback(
    async (connectorId: string | undefined, notifyResult = false) => {
      if (!connectorId) {
        setFeishuChats([])
        return
      }
      setLoadingChats(true)
      if (notifyResult) setNotice(null)
      try {
        const chats = await api.fetchConnectorChats(connectorId)
        setFeishuChats(chats)
        setSelectedMemberChatId(prev => (prev && chats.some(c => c.chatId === prev) ? prev : (chats[0]?.chatId ?? '')))
        if (notifyResult) {
          pushNotice('success', `已同步 ${chats.length} 个飞书群。`)
        }
      } catch (err) {
        if (notifyResult) {
          pushNotice('error', `拉取飞书群失败：${err instanceof Error ? err.message : String(err)}`)
        }
      } finally {
        setLoadingChats(false)
      }
    },
    [pushNotice],
  )

  useEffect(() => {
    void fetchChats(draft.feishu.connectorId, false)
  }, [draft.feishu.connectorId, fetchChats])

  useEffect(() => {
    if (draft.feishu.whoCanAsk.mode !== 'whitelist' || !draft.feishu.connectorId || !selectedMemberChatId) {
      setChatMembers([])
      return
    }
    let cancelled = false
    setLoadingMembers(true)
    api
      .fetchConnectorMembers(draft.feishu.connectorId, selectedMemberChatId)
      .then(members => {
        if (!cancelled) setChatMembers(members)
      })
      .catch(() => {
        if (!cancelled) setChatMembers([])
      })
      .finally(() => {
        if (!cancelled) setLoadingMembers(false)
      })
    return () => {
      cancelled = true
    }
  }, [draft.feishu.whoCanAsk.mode, draft.feishu.connectorId, selectedMemberChatId])

  const refreshMembersAndChats = async () => {
    if (!draft.feishu.connectorId) return
    await fetchChats(draft.feishu.connectorId, false)
    if (!selectedMemberChatId) return
    setLoadingMembers(true)
    try {
      const members = await api.fetchConnectorMembers(draft.feishu.connectorId, selectedMemberChatId)
      setChatMembers(members)
      pushNotice('success', `已刷新群列表与 ${members.length} 位群成员。`)
    } catch (err) {
      pushNotice('error', `拉取群成员失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setLoadingMembers(false)
    }
  }

  const modelOptions = catalog?.models ?? []
  const currentModelId = draft.harness.model ?? ''
  const selectedModelMeta =
    modelOptions.find(m => m.id === currentModelId) ??
    (catalog?.defaultModel ? modelOptions.find(m => m.id === catalog.defaultModel) : undefined)
  const defaultModelLabel = catalog?.defaultModel
    ? (modelOptions.find(m => m.id === catalog.defaultModel)?.label ?? catalog.defaultModel)
    : undefined
  const effortChoices =
    selectedModelMeta && selectedModelMeta.efforts.length > 0
      ? selectedModelMeta.efforts
      : ['low', 'medium', 'high', 'xhigh', 'max']
  const currentHarnessLabel =
    harnesses.find(h => h.id === draft.harness.provider)?.label ?? draft.harness.provider
  const selectedConnector = connectors.find(c => c.id === draft.feishu.connectorId)

  const allSelectableGroups: Array<{ chatId: string; name: string }> = [
    ...feishuChats.map(c => ({ chatId: c.chatId, name: c.name || c.chatId })),
    ...draft.feishu.groups
      .filter(g => !feishuChats.some(c => c.chatId === g.chatId))
      .map(g => ({ chatId: g.chatId, name: g.name || g.chatId })),
  ]
  const availableGroupsToAdd = feishuChats.filter(c => !draft.feishu.groups.some(g => g.chatId === c.chatId))

  const addGroupRule = (chatId: string, name?: string, trigger: 'mention' | 'all' = 'mention') => {
    const cleanId = chatId.trim()
    if (!cleanId) return
    if (draft.feishu.groups.some(g => g.chatId === cleanId)) return
    patchDraft(prev => ({
      ...prev,
      feishu: {
        ...prev.feishu,
        groups: [...prev.feishu.groups, { chatId: cleanId, name: name?.trim() || undefined, trigger }],
      },
    }))
  }

  const toggleWhitelistUser = (openId: string, name?: string) => {
    const cleanId = openId.trim()
    if (!cleanId) return
    patchDraft(prev => {
      const exists = prev.feishu.whoCanAsk.whitelist.some(u => u.openId === cleanId)
      return {
        ...prev,
        feishu: {
          ...prev.feishu,
          whoCanAsk: {
            ...prev.feishu.whoCanAsk,
            mode: prev.feishu.whoCanAsk.mode === 'only_owner' ? 'whitelist' : prev.feishu.whoCanAsk.mode,
            whitelist: exists
              ? prev.feishu.whoCanAsk.whitelist.filter(u => u.openId !== cleanId)
              : [...prev.feishu.whoCanAsk.whitelist, { openId: cleanId, name: name?.trim() || undefined }],
          },
        },
      }
    })
  }

  const addAllWhitelistUsers = (members: FeishuMemberItem[]) => {
    if (members.length === 0) return
    patchDraft(prev => {
      const existingIds = new Set(prev.feishu.whoCanAsk.whitelist.map(u => u.openId))
      const additions = members
        .filter(m => m.openId && !existingIds.has(m.openId))
        .map(m => ({ openId: m.openId, name: m.name?.trim() || undefined }))
      if (additions.length === 0) return prev
      return {
        ...prev,
        feishu: {
          ...prev.feishu,
          whoCanAsk: {
            ...prev.feishu.whoCanAsk,
            whitelist: [...prev.feishu.whoCanAsk.whitelist, ...additions],
          },
        },
      }
    })
  }

  return (
    <div className="content-scroll">
      <FloatingToast notice={notice} onClose={() => setNotice(null)} />

      <div className="settings-container">
        {draft.feishu.connectorId &&
          draft.feishu.whoCanAsk.mode !== 'anyone' &&
          !selectedConnector?.defaultOwnerOpenId && (
            <div className="banner warn">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong>尚未绑定 Owner：</strong>当前「Who can ask」为
                {draft.feishu.whoCanAsk.mode === 'only_owner' ? '仅自己' : '白名单'}
                模式且飞书连接器尚未认主。直接去飞书<strong>私聊该机器人发任意一句话</strong>即可自动认主，或在「飞书连接器」中配置默认 Owner。
              </div>
            </div>
          )}

        {draft.feishu.connectorId &&
          draft.feishu.groups.length === 0 &&
          !draft.feishu.allowOtherGroups && (
            <div className="banner warn">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong>尚未配置接收群聊：</strong>当前「指定接收的飞书群」为空且未开启「接收其他已加入群的 @ 消息」，在群里 @ 机器人不会触发（仅私聊生效）。请在下方拉取并添加目标群。
              </div>
            </div>
          )}

        {summary.overlaps.length > 0 && (
          <div className="banner warn">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>检测到接收范围重叠：</strong>
              {summary.overlaps.map((o, i) => (
                <div key={i}>{o.detail}</div>
              ))}
            </div>
          </div>
        )}

        {/* Header Card */}
        <div className="group-card">
          <div className="group-row">
            <div className="row-left" style={{ alignItems: 'center', flex: 1 }}>
              <div className="bot-avatar" style={{ width: 42, height: 42, fontSize: 22 }}>
                {draft.avatar}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <input
                  className="input"
                  style={{ fontWeight: 600, fontSize: 15, width: '100%', maxWidth: 320 }}
                  value={draft.name}
                  onChange={e => patchDraft(prev => ({ ...prev, name: e.target.value }))}
                />
                <div className="row-desc mono">{summary.workspaceDir}</div>
              </div>
            </div>
            <div className="row-right">
              <button className="btn btn-primary" disabled={!dirty || saving} onClick={saveAll}>
                <Save size={14} />
                {saving ? '保存中…' : '保存更改'}
              </button>
              <button className="btn btn-danger" onClick={() => setConfirmDeleteBot(true)}>
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        </div>

        {/* Agent & Permissions */}
        <div>
          <div className="section-label">Agent</div>
          <div className="group-card">
            <div className="group-row stack">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div className="row-left">
                  <Bot size={16} className="row-icon" />
                  <div>
                    <div className="row-title">Harness</div>
                    <div className="row-desc">一个 Bot 绑定一个执行底层，支持 Antigravity、Codex、Claude Code、DSH</div>
                  </div>
                </div>
                <div className="row-right">
                  <select
                    className="select"
                    value={draft.harness.provider}
                    onChange={e => {
                      const nextProvider = e.target.value as HarnessProvider
                      setCatalog(null)
                      patchDraft(prev => ({
                        ...prev,
                        harness: { provider: nextProvider },
                        sessionPolicy: prev.sessionPolicy.boundSession
                          ? {
                              ...prev.sessionPolicy,
                              boundSession: {
                                ...prev.sessionPolicy.boundSession,
                                harness: nextProvider,
                              },
                            }
                          : prev.sessionPolicy,
                      }))
                    }}
                  >
                    {harnesses.map(h => (
                      <option key={h.id} value={h.id}>
                        {h.label} {h.available ? '' : '(未安装)'}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void discoverModels(draft.harness.provider, true)}
                    disabled={loadingModels}
                  >
                    <RefreshCw size={13} />
                    {loadingModels ? '刷新中…' : '刷新模型'}
                  </button>
                </div>
              </div>

              <div className="row-body">
                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">模型 (Model)</label>
                    <select
                      className="select"
                      value={currentModelId}
                      onChange={e => {
                        const nextModel = e.target.value || undefined
                        const nextMeta = modelOptions.find(m => m.id === nextModel)
                        patchDraft(prev => ({
                          ...prev,
                          harness: {
                            ...prev.harness,
                            model: nextModel,
                            reasoningEffort:
                              prev.harness.reasoningEffort &&
                              nextMeta &&
                              nextMeta.efforts.length > 0 &&
                              !nextMeta.efforts.includes(prev.harness.reasoningEffort)
                                ? undefined
                                : prev.harness.reasoningEffort,
                          },
                        }))
                      }}
                    >
                      <option value="">
                        {defaultModelLabel ? `默认（${defaultModelLabel}）` : '默认（跟随账号）'}
                      </option>
                      {currentModelId && !modelOptions.some(m => m.id === currentModelId) && (
                        <option value={currentModelId}>{currentModelId}</option>
                      )}
                      {modelOptions.map(m => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="field">
                    <label className="field-label">思考强度 (Reasoning / Effort)</label>
                    <select
                      className="select"
                      value={draft.harness.reasoningEffort ?? ''}
                      onChange={e =>
                        patchDraft(prev => ({
                          ...prev,
                          harness: { ...prev.harness, reasoningEffort: e.target.value || undefined },
                        }))
                      }
                    >
                      <option value="">默认</option>
                      {draft.harness.reasoningEffort && !effortChoices.includes(draft.harness.reasoningEffort) && (
                        <option value={draft.harness.reasoningEffort}>{draft.harness.reasoningEffort}</option>
                      )}
                      {effortChoices.map(level => (
                        <option key={level} value={level}>
                          {level}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {draft.harness.provider === 'antigravity' && (
                  <div className="field">
                    <label className="field-label">归属 Antigravity 项目（新建会话不再归入 CLI Project）</label>
                    <select
                      className="select"
                      value={draft.harness.project ?? ''}
                      onChange={e =>
                        patchDraft(prev => ({
                          ...prev,
                          harness: { ...prev.harness, project: e.target.value || undefined },
                        }))
                      }
                    >
                      <option value="">自动匹配 Bound project 目录（未匹配时归入 CLI Project）</option>
                      {draft.harness.project && !agyProjects.some(p => p.id === draft.harness.project) && (
                        <option value={draft.harness.project}>{draft.harness.project}</option>
                      )}
                      {agyProjects.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            </div>

            <div className="group-row">
              <div className="row-left">
                <Shield size={16} className="row-icon" />
                <div>
                  <div className="row-title">Permissions（权限）</div>
                  <div className="row-desc">
                    默认 Full Access（最大 Danger 权限，跳过沙箱与确认）；也可降级为工作区可写或只读
                  </div>
                </div>
              </div>
              <div className="row-right">
                <select
                  className="select"
                  value={draft.permissionMode}
                  onChange={e => patchDraft(prev => ({ ...prev, permissionMode: e.target.value as PermissionMode }))}
                >
                  <option value="full-access">Full Access（Danger 最大权限）</option>
                  <option value="workspace-write">Workspace Write（工作区可写）</option>
                  <option value="read-only">Read-only（只读分析）</option>
                </select>
              </div>
            </div>

            <div className="group-row">
              <div className="row-left">
                <Activity size={16} className="row-icon" />
                <div>
                  <div className="row-title">Active（激活 / 暂停）</div>
                  <div className="row-desc">
                    {draft.active ? '当前已激活，正在按接收范围响应飞书消息' : '已暂停，不会响应任何飞书消息'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label="Toggle Active"
                className={`toggle ${draft.active ? 'on' : ''}`}
                onClick={toggleActiveImmediately}
              />
            </div>
          </div>
        </div>

        {/* Safety Guardrails */}
        <div>
          <div className="section-label">Safety Guardrails（安全护栏）</div>
          <div className="group-card">
            <div className="group-row">
              <div className="row-left">
                <KeyRound size={16} className="row-icon" />
                <div>
                  <div className="row-title">出站敏感凭据自动脱敏</div>
                  <div className="row-desc">
                    回复发回飞书前自动拦截并打码私钥块、API Key、GitHub/AWS Token 与 .env 密钥值（脱敏记录写入全局日志）
                  </div>
                </div>
              </div>
              <button
                type="button"
                className={`toggle ${draft.guardrails.redactOutboundSecrets ? 'on' : ''}`}
                onClick={() =>
                  patchDraft(prev => ({
                    ...prev,
                    guardrails: {
                      ...prev.guardrails,
                      redactOutboundSecrets: !prev.guardrails.redactOutboundSecrets,
                    },
                  }))
                }
              />
            </div>

            <div className="group-row">
              <div className="row-left">
                <ShieldAlert size={16} className="row-icon" />
                <div>
                  <div className="row-title">群聊历史防提示词注入隔离</div>
                  <div className="row-desc">
                    用不可信上下文边界包裹预拉取的群聊历史，防止群内其他成员的消息诱导 Bot 越权执行指令
                  </div>
                </div>
              </div>
              <button
                type="button"
                className={`toggle ${draft.guardrails.isolateUntrustedHistory ? 'on' : ''}`}
                onClick={() =>
                  patchDraft(prev => ({
                    ...prev,
                    guardrails: {
                      ...prev.guardrails,
                      isolateUntrustedHistory: !prev.guardrails.isolateUntrustedHistory,
                    },
                  }))
                }
              />
            </div>

            <div className="group-row">
              <div className="row-left">
                <Lock size={16} className="row-icon" />
                <div>
                  <div className="row-title">禁止外泄敏感文件与凭据</div>
                  <div className="row-desc">
                    系统指令级约束：禁止向飞书发送 .env / SSH 私钥 / 本地凭据文件内容，禁止将密钥写入 MEMORY.md
                  </div>
                </div>
              </div>
              <button
                type="button"
                className={`toggle ${draft.guardrails.blockSensitiveFileLeak ? 'on' : ''}`}
                onClick={() =>
                  patchDraft(prev => ({
                    ...prev,
                    guardrails: {
                      ...prev.guardrails,
                      blockSensitiveFileLeak: !prev.guardrails.blockSensitiveFileLeak,
                    },
                  }))
                }
              />
            </div>
          </div>
        </div>

        {/* Project & Session Context */}
        <div>
          <div className="section-label">Project & Session Context</div>
          <div className="group-card">
            <div className="group-row stack">
              <div className="row-left">
                <Folder size={16} className="row-icon" />
                <div style={{ flex: 1 }}>
                  <div className="row-title">Bound project（绑定工作目录，可选）</div>
                  <div className="row-desc">留空则以 Bot 自身目录（{summary.workspaceDir}）作为工作区</div>
                </div>
              </div>
              <div className="row-body">
                <input
                  className="input mono"
                  placeholder="None (standalone) — 输入绝对路径以绑定到指定代码仓或工作目录"
                  value={draft.boundProject ?? ''}
                  onChange={e => patchDraft(prev => ({ ...prev, boundProject: e.target.value || undefined }))}
                />
              </div>
            </div>

            <div className="group-row stack">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div className="row-left">
                  <Link2 size={16} className="row-icon" />
                  <div>
                    <div className="row-title">Bot 默认会话模式</div>
                    <div className="row-desc">
                      优先级：<strong>1. 飞书群绑定会话 ＞ 2. Bot 默认绑定会话</strong>
                    </div>
                  </div>
                </div>
                <select
                  className="select"
                  style={{ width: 'auto' }}
                  value={draft.sessionPolicy.mode}
                  onChange={e => {
                    const mode = e.target.value as 'isolated' | 'bound'
                    patchDraft(prev => ({
                      ...prev,
                      sessionPolicy: {
                        ...prev.sessionPolicy,
                        mode,
                        boundSession:
                          mode === 'bound'
                            ? {
                                harness: prev.harness.provider,
                                sessionId: prev.sessionPolicy.boundSession?.sessionId ?? '',
                                ...(prev.sessionPolicy.boundSession?.name
                                  ? { name: prev.sessionPolicy.boundSession.name }
                                  : {}),
                                ...(prev.sessionPolicy.boundSession?.directory
                                  ? { directory: prev.sessionPolicy.boundSession.directory }
                                  : {}),
                              }
                            : prev.sessionPolicy.boundSession,
                      },
                    }))
                  }}
                >
                  <option value="isolated">新建独立会话（默认按话题新建）</option>
                  <option value="bound">Bot 绑定特定原生会话</option>
                </select>
              </div>

              {draft.sessionPolicy.mode === 'bound' && draft.sessionPolicy.boundSession && (
                <div className="row-body" style={{ gap: 8, paddingTop: 2 }}>
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label">{currentHarnessLabel} 原生 Session ID（Bot 级默认绑定）</label>
                      <input
                        className="input mono"
                        placeholder="输入原生 Session ID（UUID 或 DSH session ID）"
                        value={draft.sessionPolicy.boundSession.sessionId}
                        onChange={e =>
                          patchDraft(prev => ({
                            ...prev,
                            sessionPolicy: {
                              ...prev.sessionPolicy,
                              boundSession: {
                                ...prev.sessionPolicy.boundSession!,
                                harness: prev.harness.provider,
                                sessionId: e.target.value,
                                directory: undefined,
                              },
                            },
                          }))
                        }
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">会话名称（方便记忆，校验/保存时可自动读取）</label>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          className="input"
                          style={{ flex: 1 }}
                          placeholder="如：SIF 主研发会话 / 线上巡检专用"
                          value={draft.sessionPolicy.boundSession.name ?? ''}
                          onChange={e =>
                            patchDraft(prev => ({
                              ...prev,
                              sessionPolicy: {
                                ...prev.sessionPolicy,
                                boundSession: {
                                  ...prev.sessionPolicy.boundSession!,
                                  harness: prev.harness.provider,
                                  name: e.target.value,
                                },
                              },
                            }))
                          }
                        />
                        <button
                          type="button"
                          className="btn"
                          onClick={verifyBoundSession}
                          disabled={validatingSession || !draft.sessionPolicy.boundSession.sessionId.trim()}
                        >
                          <CheckCircle2 size={14} />
                          {validatingSession ? '校验中…' : '校验会话'}
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                    {draft.sessionPolicy.boundSession.directory
                      ? `自动探测目录：${draft.sessionPolicy.boundSession.directory}`
                      : '工作目录将在校验、保存或运行时自动从本机原生会话元数据探测（无需手填）'}
                  </div>
                </div>
              )}
            </div>

            {/* Per-group session bindings (highest priority) */}
            <div className="group-row stack">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div className="row-left">
                  <Link2 size={16} className="row-icon" />
                  <div>
                    <div className="row-title">飞书群特定会话绑定（最高优先级）</div>
                    <div className="row-desc">
                      为指定飞书群单独绑定一个 {currentHarnessLabel} 原生会话；命中时优先于上方的 Bot 级绑定，其他群继续走 Bot 默认策略
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  <span className="badge">{Object.keys(draft.sessionPolicy.chatOverrides).length} 个群绑定</span>
                  {selectedConnector && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void fetchChats(draft.feishu.connectorId, true)}
                      disabled={loadingChats}
                    >
                      <RefreshCw size={12} />
                      {loadingChats ? '拉取中…' : '刷新群列表'}
                    </button>
                  )}
                </div>
              </div>

              <div className="row-body">
                {Object.entries(draft.sessionPolicy.chatOverrides).length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {Object.entries(draft.sessionPolicy.chatOverrides).map(([chatId, target]) => {
                      const groupName =
                        draft.feishu.groups.find(g => g.chatId === chatId)?.name ??
                        feishuChats.find(c => c.chatId === chatId)?.name
                      const expanded = Boolean(expandedOverrides[chatId])
                      const toggleExpanded = () =>
                        setExpandedOverrides(prev => ({ ...prev, [chatId]: !prev[chatId] }))
                      return (
                        <div
                          key={chatId}
                          style={{
                            borderRadius: 7,
                            background: '#141416',
                            border: '1px solid var(--border)',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            onClick={toggleExpanded}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              padding: '8px 10px',
                              cursor: 'pointer',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1, flexWrap: 'wrap' }}>
                              {expanded ? (
                                <ChevronDown size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                              ) : (
                                <ChevronRight size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                              )}
                              <strong>{groupName || chatId}</strong>
                              {target.name ? (
                                <span className="badge">{target.name}</span>
                              ) : (
                                <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                  {target.sessionId.slice(0, 12)}…
                                </span>
                              )}
                            </div>
                            <div
                              style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
                              onClick={e => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={validatingOverrideChatId === chatId}
                                onClick={() => void verifyOverrideSession(chatId, target.sessionId)}
                              >
                                <CheckCircle2 size={12} />
                                {validatingOverrideChatId === chatId ? '校验中…' : '校验'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() =>
                                  patchDraft(prev => {
                                    const next = { ...prev.sessionPolicy.chatOverrides }
                                    delete next[chatId]
                                    return {
                                      ...prev,
                                      sessionPolicy: { ...prev.sessionPolicy, chatOverrides: next },
                                    }
                                  })
                                }
                              >
                                <X size={14} />
                              </button>
                            </div>
                          </div>
                          {expanded && (
                            <div
                              className="mono"
                              style={{
                                padding: '8px 10px 10px 32px',
                                borderTop: '1px solid var(--border)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 4,
                                fontSize: 11.5,
                                color: 'var(--text-muted)',
                              }}
                            >
                              <div>群 ID: {chatId}</div>
                              <div>Session ID: {target.sessionId}</div>
                              {target.name && <div>会话名称: {target.name}</div>}
                              {target.directory && (
                                <div style={{ color: 'var(--text-dim)' }}>自动探测目录: {target.directory}</div>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                <div
                  style={{
                    background: '#141416',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label">选择飞书群</label>
                      <select
                        className="select"
                        value={newOverrideChatId}
                        onChange={e => setNewOverrideChatId(e.target.value)}
                        disabled={!selectedConnector && allSelectableGroups.length === 0}
                      >
                        <option value="">
                          {!selectedConnector && allSelectableGroups.length === 0
                            ? '请先在下方连接飞书机器人…'
                            : loadingChats && allSelectableGroups.length === 0
                              ? '正在拉取飞书群列表…'
                              : allSelectableGroups.length === 0
                                ? '暂无已加入的飞书群（请将机器人拉入群后点刷新）'
                                : '请选择要绑定会话的飞书群…'}
                        </option>
                        {allSelectableGroups.map(g => {
                          const alreadyBound = Boolean(draft.sessionPolicy.chatOverrides[g.chatId])
                          const baseLabel = g.name === g.chatId ? g.chatId : `${g.name} (${g.chatId})`
                          return (
                            <option key={g.chatId} value={g.chatId}>
                              {alreadyBound ? `${baseLabel} · 已绑定` : baseLabel}
                            </option>
                          )
                        })}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">{currentHarnessLabel} 原生 Session ID</label>
                      <input
                        className="input mono"
                        placeholder="UUID 或 DSH session ID"
                        value={newOverrideSessionId}
                        onChange={e => setNewOverrideSessionId(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <label className="field-label">会话名称（方便记忆，留空可在校验/保存时自动读取）</label>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="input"
                        style={{ flex: 1 }}
                        placeholder="如：发布值班群专用会话"
                        value={newOverrideSessionName}
                        onChange={e => setNewOverrideSessionName(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={addGroupSessionOverride}
                        disabled={!newOverrideChatId.trim() || !newOverrideSessionId.trim()}
                      >
                        添加群绑定
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Soul & Memory */}
        <div>
          <div className="section-label">Soul and memory</div>
          <div className="group-card">
            <div className="group-row clickable" onClick={() => onOpenFile('SOUL.md')}>
              <div className="row-left">
                <Smile size={16} className="row-icon" />
                <div>
                  <div className="row-title">Soul</div>
                  <div className="row-desc">编辑 SOUL.md 定义 Bot 的角色、职责与边界</div>
                </div>
              </div>
              <div className="row-right">
                <span className="mono" style={{ color: 'var(--text-muted)' }}>
                  SOUL.md
                </span>
                <ChevronRight size={15} color="var(--text-dim)" />
              </div>
            </div>

            <div className="group-row clickable" onClick={() => onOpenFile('MEMORY.md')}>
              <div className="row-left">
                <Brain size={16} className="row-icon" />
                <div>
                  <div className="row-title">Memory</div>
                  <div className="row-desc">查看与编辑 MEMORY.md 及 memory/ 主题文件</div>
                </div>
              </div>
              <div className="row-right">
                <span style={{ color: 'var(--text-muted)' }}>{summary.memoryFileCount} files</span>
                <ChevronRight size={15} color="var(--text-dim)" />
              </div>
            </div>
          </div>
        </div>

        {/* Feishu Connector & Access Scope */}
        <div>
          <div className="section-label">Feishu & Access Scope（飞书连接与使用范围）</div>
          <div className="group-card">
            <div className="group-row">
              <div className="row-left">
                <Plug size={16} className="row-icon" />
                <div>
                  <div className="row-title">连接的飞书机器人</div>
                  <div className="row-desc">一个飞书机器人可被多个本地 Bot 共享，按各自接收范围分流</div>
                </div>
              </div>
              <div className="row-right">
                <select
                  className="select"
                  value={draft.feishu.connectorId ?? ''}
                  onChange={e =>
                    patchDraft(prev => ({
                      ...prev,
                      feishu: { ...prev.feishu, connectorId: e.target.value || undefined },
                    }))
                  }
                >
                  <option value="">未连接</option>
                  {connectors.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.appId})
                    </option>
                  ))}
                </select>
                <button type="button" className="btn btn-sm" onClick={onOpenConnectors}>
                  新建 / 管理
                </button>
              </div>
            </div>

            {/* Who can ask */}
            <div className="group-row stack">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div className="row-left">
                  <Users size={16} className="row-icon" />
                  <div>
                    <div className="row-title">Who can ask（谁可以和我聊天）</div>
                    <div className="row-desc">
                      默认仅自己（Only you
                      {selectedConnector?.defaultOwnerOpenId
                        ? ` · ${selectedConnector.defaultOwnerName || selectedConnector.defaultOwnerOpenId}`
                        : ''}
                      ），可按需给指定用户开通白名单
                    </div>
                  </div>
                </div>
                <select
                  className="select"
                  style={{ width: 'auto' }}
                  value={draft.feishu.whoCanAsk.mode}
                  onChange={e =>
                    patchDraft(prev => ({
                      ...prev,
                      feishu: {
                        ...prev.feishu,
                        whoCanAsk: {
                          ...prev.feishu.whoCanAsk,
                          mode: e.target.value as 'only_owner' | 'whitelist' | 'anyone',
                        },
                      },
                    }))
                  }
                >
                  <option value="only_owner">
                    Only you（仅自己
                    {selectedConnector?.defaultOwnerOpenId
                      ? ` · ${selectedConnector.defaultOwnerName || selectedConnector.defaultOwnerOpenId}`
                      : ''}
                    ）
                  </option>
                  <option value="whitelist">Only you + 白名单用户</option>
                  <option value="anyone">Anyone（接收范围内的所有人）</option>
                </select>
              </div>

              {draft.feishu.whoCanAsk.mode !== 'anyone' && !selectedConnector?.defaultOwnerOpenId && (
                <div className="row-body" style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  {selectedConnector
                    ? '当前飞书连接器尚未绑定 Owner：直接私聊机器人发一句话即可自动认主，或在「飞书连接器」管理中设置。'
                    : '请先在上方选择连接的飞书机器人，Owner 将自动继承该连接器。'}
                </div>
              )}

              {draft.feishu.whoCanAsk.mode === 'whitelist' && (() => {
                const ownerId = selectedConnector?.defaultOwnerOpenId
                const selectableMembers = chatMembers.filter(m => !ownerId || m.openId !== ownerId)
                const keyword = memberSearch.trim().toLowerCase()
                const filteredMembers = keyword
                  ? selectableMembers.filter(m => m.name.toLowerCase().includes(keyword))
                  : selectableMembers
                const whitelistSet = new Set(draft.feishu.whoCanAsk.whitelist.map(u => u.openId))
                const unaddedFiltered = filteredMembers.filter(m => !whitelistSet.has(m.openId))

                return (
                  <div className="row-body">
                    <div className="field">
                      <label className="field-label">
                        白名单用户
                        {draft.feishu.whoCanAsk.whitelist.length > 0 && `（${draft.feishu.whoCanAsk.whitelist.length} 人）`}
                      </label>
                      <div className="chip-list">
                        {draft.feishu.whoCanAsk.whitelist.length === 0 && (
                          <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>暂无白名单用户，可在下方选择群成员点击添加</span>
                        )}
                        {draft.feishu.whoCanAsk.whitelist.map(user => (
                          <span key={user.openId} className="chip" title={user.openId}>
                            <span>{user.name || user.openId}</span>
                            <button
                              type="button"
                              title="移出白名单"
                              onClick={() => toggleWhitelistUser(user.openId, user.name)}
                            >
                              <X size={12} />
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>

                    {selectedConnector && (
                      <div
                        style={{
                          background: '#141416',
                          border: '1px solid var(--border)',
                          borderRadius: 8,
                          padding: 10,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            从群成员添加
                          </span>
                          <select
                            className="select"
                            style={{ width: 'auto', minWidth: 180, maxWidth: 280 }}
                            value={selectedMemberChatId}
                            disabled={loadingChats || feishuChats.length === 0}
                            onChange={e => {
                              setSelectedMemberChatId(e.target.value)
                              setMemberSearch('')
                            }}
                          >
                            {feishuChats.length === 0 ? (
                              <option value="">{loadingChats ? '正在加载群列表…' : '暂无可选飞书群'}</option>
                            ) : (
                              feishuChats.map(c => (
                                <option key={c.chatId} value={c.chatId}>
                                  {c.name}
                                </option>
                              ))
                            )}
                          </select>
                          <div style={{ position: 'relative', flex: '1 1 140px', maxWidth: 200 }}>
                            <Search
                              size={12}
                              style={{
                                position: 'absolute',
                                left: 9,
                                top: '50%',
                                transform: 'translateY(-50%)',
                                color: 'var(--text-dim)',
                                pointerEvents: 'none',
                              }}
                            />
                            <input
                              type="text"
                              className="input"
                              style={{ paddingLeft: 26, height: 30, fontSize: 12 }}
                              placeholder="搜索群成员…"
                              value={memberSearch}
                              onChange={e => setMemberSearch(e.target.value)}
                            />
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            title="刷新群列表与成员"
                            onClick={() => void refreshMembersAndChats()}
                            disabled={loadingChats || loadingMembers}
                          >
                            <RefreshCw size={12} />
                          </button>
                          {unaddedFiltered.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ marginLeft: 'auto' }}
                              onClick={() => addAllWhitelistUsers(unaddedFiltered)}
                            >
                              全部添加 ({unaddedFiltered.length})
                            </button>
                          )}
                        </div>

                        {loadingMembers ? (
                          <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '2px 0' }}>正在加载群成员…</div>
                        ) : filteredMembers.length === 0 ? (
                          <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '2px 0' }}>
                            {selectableMembers.length === 0 ? '该群暂无其他可添加成员' : '未找到匹配的群成员'}
                          </div>
                        ) : (
                          <div className="chip-list">
                            {filteredMembers.map(member => {
                              const added = whitelistSet.has(member.openId)
                              return (
                                <button
                                  key={member.openId}
                                  type="button"
                                  title={added ? `${member.name}（点击移出白名单）` : `${member.name}（点击加入白名单）`}
                                  onClick={() => toggleWhitelistUser(member.openId, member.name)}
                                  className="chip"
                                  style={{
                                    cursor: 'pointer',
                                    borderColor: added ? 'rgba(74, 222, 128, 0.45)' : 'var(--border)',
                                    background: added ? 'rgba(34, 197, 94, 0.12)' : 'transparent',
                                    color: added ? '#86efac' : 'var(--text)',
                                    transition: 'all 0.15s ease',
                                  }}
                                >
                                  {added ? <Check size={12} /> : <Plus size={12} style={{ color: 'var(--text-dim)' }} />}
                                  <span>{member.name}</span>
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })()}
            </div>

            {/* DM & Group scope */}
            <div className="group-row">
              <div className="row-left">
                <MessageSquare size={16} className="row-icon" />
                <div>
                  <div className="row-title">接收私聊消息（DM）</div>
                  <div className="row-desc">允许有权限的用户直接私聊飞书机器人触发本 Bot</div>
                </div>
              </div>
              <button
                type="button"
                className={`toggle ${draft.feishu.allowDm ? 'on' : ''}`}
                onClick={() =>
                  patchDraft(prev => ({ ...prev, feishu: { ...prev.feishu, allowDm: !prev.feishu.allowDm } }))
                }
              />
            </div>

            <div className="group-row">
              <div className="row-left">
                <AtSign size={16} className="row-icon" />
                <div>
                  <div className="row-title">接收其他已加入群的 @ 消息</div>
                  <div className="row-desc">未在下方单列的群里，只要 @ 机器人也会由本 Bot 响应</div>
                </div>
              </div>
              <button
                type="button"
                className={`toggle ${draft.feishu.allowOtherGroups ? 'on' : ''}`}
                onClick={() =>
                  patchDraft(prev => ({
                    ...prev,
                    feishu: { ...prev.feishu, allowOtherGroups: !prev.feishu.allowOtherGroups },
                  }))
                }
              />
            </div>

            <div className="group-row">
              <div className="row-left">
                <History size={16} className="row-icon" />
                <div>
                  <div className="row-title">自动附带飞书历史消息数</div>
                  <div className="row-desc">
                    首次进入群/话题时预拉取最近 N 条背景，后续轮次仅按此上限拉取新增插话（范围 0–50；设为 0 则关闭自动预拉取）
                  </div>
                </div>
              </div>
              <div className="row-right">
                <input
                  type="number"
                  min={0}
                  max={50}
                  className="input mono"
                  style={{ width: 84, textAlign: 'right' }}
                  value={draft.feishu.contextMessageCount}
                  onChange={e => {
                    const num = Number(e.target.value)
                    const clamped = Number.isFinite(num) ? Math.min(50, Math.max(0, Math.trunc(num))) : 0
                    patchDraft(prev => ({
                      ...prev,
                      feishu: { ...prev.feishu, contextMessageCount: clamped },
                    }))
                  }}
                />
                <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>条</span>
              </div>
            </div>

            <div className="group-row stack">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div className="row-left">
                  <MessagesSquare size={16} className="row-icon" />
                  <div>
                    <div className="row-title">指定接收的飞书群</div>
                    <div className="row-desc">从已加入的飞书群中选择本 Bot 负责响应的群聊，并配置触发方式</div>
                  </div>
                </div>
                {selectedConnector && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void fetchChats(draft.feishu.connectorId, true)}
                    disabled={loadingChats}
                  >
                    <RefreshCw size={12} />
                    {loadingChats ? '拉取中…' : '刷新群列表'}
                  </button>
                )}
              </div>

              <div className="row-body">
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    className="select"
                    style={{ flex: 1, minWidth: 220 }}
                    value={selectedAddGroupChatId}
                    onChange={e => setSelectedAddGroupChatId(e.target.value)}
                    disabled={!selectedConnector || availableGroupsToAdd.length === 0}
                  >
                    <option value="">
                      {!selectedConnector
                        ? '请先在上方选择连接的飞书机器人…'
                        : loadingChats && feishuChats.length === 0
                          ? '正在拉取飞书群列表…'
                          : feishuChats.length === 0
                            ? '暂无已加入的飞书群（将机器人拉入群后点击刷新）'
                            : availableGroupsToAdd.length === 0
                              ? '所有已拉取的飞书群均已添加'
                              : '选择要添加的飞书群…'}
                    </option>
                    {availableGroupsToAdd.map(chat => (
                      <option key={chat.chatId} value={chat.chatId}>
                        {chat.name === chat.chatId ? chat.chatId : `${chat.name} (${chat.chatId})`}
                      </option>
                    ))}
                  </select>
                  <select
                    className="select"
                    style={{ width: 'auto' }}
                    value={selectedAddGroupTrigger}
                    onChange={e => setSelectedAddGroupTrigger(e.target.value as 'mention' | 'all')}
                    disabled={!selectedConnector || availableGroupsToAdd.length === 0}
                  >
                    <option value="mention">仅 @ 触发</option>
                    <option value="all">全部消息</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!selectedAddGroupChatId}
                    onClick={() => {
                      const chosen = availableGroupsToAdd.find(c => c.chatId === selectedAddGroupChatId)
                      if (!chosen) return
                      addGroupRule(chosen.chatId, chosen.name, selectedAddGroupTrigger)
                      setSelectedAddGroupChatId('')
                    }}
                  >
                    添加群
                  </button>
                </div>

                {draft.feishu.groups.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {draft.feishu.groups.map(group => (
                      <div
                        key={group.chatId}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          padding: '7px 10px',
                          borderRadius: 7,
                          background: '#141416',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 500 }}>{group.name || group.chatId}</div>
                          <div className="mono" style={{ color: 'var(--text-dim)', fontSize: 11 }}>
                            {group.chatId}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <select
                            className="select"
                            style={{ width: 'auto' }}
                            value={group.trigger}
                            onChange={e =>
                              patchDraft(prev => ({
                                ...prev,
                                feishu: {
                                  ...prev.feishu,
                                  groups: prev.feishu.groups.map(item =>
                                    item.chatId === group.chatId
                                      ? { ...item, trigger: e.target.value as 'mention' | 'all' }
                                      : item,
                                  ),
                                },
                              }))
                            }
                          >
                            <option value="mention">仅 @ 触发</option>
                            <option value="all">全部消息</option>
                          </select>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() =>
                              patchDraft(prev => ({
                                ...prev,
                                feishu: {
                                  ...prev.feishu,
                                  groups: prev.feishu.groups.filter(item => item.chatId !== group.chatId),
                                },
                              }))
                            }
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {dirty && (
        <div className="sticky-save-bar">
          <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>有未保存的设置更改</span>
          <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={saveAll}>
            <Save size={13} />
            {saving ? '保存中…' : '保存更改'}
          </button>
        </div>
      )}

      {confirmDeleteBot && (
        <ConfirmModal
          title="删除 Bot"
          confirmText="确认删除"
          danger
          description={
            <>
              确定删除 Bot <strong>「{draft.name}」</strong> 及其工作区目录和历史会话记录吗？此操作不可恢复。
            </>
          }
          onCancel={() => setConfirmDeleteBot(false)}
          onConfirm={async () => {
            await onDelete(draft.id)
            setConfirmDeleteBot(false)
          }}
        />
      )}
    </div>
  )
}
