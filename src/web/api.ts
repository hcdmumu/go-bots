import type {
  BotFileEntry,
  BotSessionRecord,
  BotSummary,
  BoundSession,
  ConnectorRuntimeState,
  CreateBotInput,
  FeishuChatItem,
  FeishuConnectorConfig,
  FeishuMemberItem,
  HarnessDescriptor,
  HarnessModelCatalog,
  HarnessProvider,
  RuntimeLogEntry,
  SessionDetailView,
  UpdateBotInput,
} from '../shared/types.ts'

export interface FeishuGuideData {
  consoleUrl: string
  permissions: { scope: string; required: boolean; summary: string }[]
  batchImportJson: string
  steps: { title: string; detail: string }[]
}

export interface MetaResponse {
  dataDir: string
  botsDir: string
  docsDir: string
  harnesses: HarnessDescriptor[]
  larkCli: { available: boolean; path?: string }
  feishuGuide: FeishuGuideData
}

export type ConnectorWithRuntime = FeishuConnectorConfig & { runtime: ConnectorRuntimeState }

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`)
  }
  return data
}

export const api = {
  getMeta: () => request<MetaResponse>('/api/meta'),
  listDocs: () => request<{ docsDir: string; files: string[] }>('/api/docs'),
  readDoc: (name: string) => request<{ name: string; content: string }>(`/api/docs/${encodeURIComponent(name)}`),

  listBots: () => request<{ bots: BotSummary[] }>('/api/bots').then(r => r.bots),
  createBot: (input: CreateBotInput) =>
    request<{ bot: BotSummary }>('/api/bots', { method: 'POST', body: JSON.stringify(input) }).then(r => r.bot),
  updateBot: (id: string, patch: UpdateBotInput) =>
    request<{ bot: BotSummary }>(`/api/bots/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then(r => r.bot),
  deleteBot: (id: string) => request<{ ok: boolean }>(`/api/bots/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listFiles: (botId: string) =>
    request<{ files: BotFileEntry[] }>(`/api/bots/${encodeURIComponent(botId)}/files`).then(r => r.files),
  readFile: (botId: string, path: string) =>
    request<{ path: string; content: string; readonly: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(path)}`,
    ),
  writeFile: (botId: string, path: string, content: string) =>
    request<{ path: string; content: string }>(`/api/bots/${encodeURIComponent(botId)}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path, content }),
    }),
  deleteFile: (botId: string, path: string) =>
    request<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),

  listSessions: (botId: string, params?: { search?: string; status?: string; page?: number; pageSize?: number }) => {
    const q = new URLSearchParams()
    if (params?.search) q.set('search', params.search)
    if (params?.status && params.status !== 'all') q.set('status', params.status)
    if (params?.page) q.set('page', String(params.page))
    if (params?.pageSize) q.set('pageSize', String(params.pageSize))
    const qs = q.toString() ? `?${q.toString()}` : ''
    return request<{
      sessions: BotSessionRecord[]
      total: number
      page: number
      pageSize: number
      totalPages: number
    }>(`/api/bots/${encodeURIComponent(botId)}/sessions${qs}`)
  },
  getSessionDetail: (sessionId: string, options?: { includeNative?: boolean }) => {
    const qs = options?.includeNative ? '?includeNative=true' : ''
    return request<SessionDetailView>(`/api/sessions/${encodeURIComponent(sessionId)}${qs}`)
  },
  stopSession: (sessionId: string) =>
    request<{ stopped: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' }),
  resyncSessionContext: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/resync-context`, { method: 'POST' }),
  deleteSession: (sessionId: string, options?: { deleteNative?: boolean }) => {
    const qs = options?.deleteNative ? '?deleteNative=true' : ''
    return request<{ ok: boolean; nativeDeleted: boolean; deletedPaths: string[]; warning?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}${qs}`,
      { method: 'DELETE' },
    )
  },

  discoverModels: (input: { provider: HarnessProvider; command?: string; home?: string; modelProvider?: string }) =>
    request<HarnessModelCatalog>('/api/harnesses/models', { method: 'POST', body: JSON.stringify(input) }),
  validateBoundSession: (bound: BoundSession) =>
    request<{ ok: boolean; title?: string; directory?: string }>('/api/harnesses/validate-session', {
      method: 'POST',
      body: JSON.stringify(bound),
    }),
  listAntigravityProjects: () =>
    request<{ projects: { id: string; label: string; workspaceDir: string; conversationCount: number }[] }>(
      '/api/harnesses/antigravity/projects',
    ).then(r => r.projects),

  listConnectors: () => request<{ connectors: ConnectorWithRuntime[] }>('/api/connectors').then(r => r.connectors),
  createManagedConnector: (input: { name: string; appId: string; appSecret: string; brand?: 'feishu' | 'lark' }) =>
    request<{ connector: FeishuConnectorConfig }>('/api/connectors/managed', {
      method: 'POST',
      body: JSON.stringify(input),
    }).then(r => r.connector),
  importExistingConnector: (input: { name?: string; cli: string }) =>
    request<{ connector: FeishuConnectorConfig }>('/api/connectors/import', {
      method: 'POST',
      body: JSON.stringify(input),
    }).then(r => r.connector),
  deleteConnector: (id: string) =>
    request<{ ok: boolean }>(`/api/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  updateConnectorOwner: (id: string, openId: string | null, name?: string | null) =>
    request<{ connector: FeishuConnectorConfig }>(`/api/connectors/${encodeURIComponent(id)}/owner`, {
      method: 'PATCH',
      body: JSON.stringify({ openId, name }),
    }).then(r => r.connector),
  fetchConnectorChats: (id: string) =>
    request<{ chats: FeishuChatItem[] }>(`/api/connectors/${encodeURIComponent(id)}/chats`).then(r => r.chats),
  fetchConnectorMembers: (id: string, chatId: string) =>
    request<{ members: FeishuMemberItem[] }>(
      `/api/connectors/${encodeURIComponent(id)}/chats/${encodeURIComponent(chatId)}/members`,
    ).then(r => r.members),
  startSetupListener: (id: string) =>
    request<{ ok: boolean }>(`/api/connectors/${encodeURIComponent(id)}/setup-listen/start`, { method: 'POST' }),
  stopSetupListener: (id: string) =>
    request<{ ok: boolean }>(`/api/connectors/${encodeURIComponent(id)}/setup-listen/stop`, { method: 'POST' }),

  listLogs: (params?: { botId?: string; connectorId?: string; level?: string; search?: string; limit?: number }) => {
    const q = new URLSearchParams()
    if (params?.botId) q.set('botId', params.botId)
    if (params?.connectorId) q.set('connectorId', params.connectorId)
    if (params?.level && params.level !== 'all') q.set('level', params.level)
    if (params?.search) q.set('search', params.search)
    if (params?.limit) q.set('limit', String(params.limit))
    const qs = q.toString() ? `?${q.toString()}` : ''
    return request<{ retentionDays: number; logs: RuntimeLogEntry[] }>(`/api/logs${qs}`)
  },
  clearLogs: () => request<{ ok: boolean }>('/api/logs', { method: 'DELETE' }),
}

export function subscribeEvents(onEvent: (type: string, data: unknown) => void): () => void {
  const source = new EventSource('/api/events')
  const types = ['bots_changed', 'connectors_changed', 'session_updated', 'log']
  for (const type of types) {
    source.addEventListener(type, evt => {
      try {
        onEvent(type, JSON.parse((evt as MessageEvent).data))
      } catch {
        onEvent(type, {})
      }
    })
  }
  return () => source.close()
}
