import { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import { buildInstructionDelta } from '../bot/context-sync.ts'
import { sanitizeOutboundReply, wrapUntrustedHistory } from '../bot/guardrails.ts'
import { BotStore, type SessionContextState } from '../bot/store.ts'
import { detectScopeOverlaps, evaluateScope, type IncomingFeishuMessage } from '../bot/scope.ts'
import { BotWorkspaceManager } from '../bot/workspace.ts'
import {
  addFeishuReaction,
  FeishuConnectorStore,
  listConnectorChatMembers,
  listConnectorChats,
  removeFeishuReaction,
  replyFeishuMessage,
} from '../feishu/connector.ts'
import {
  feishuContextScopeKey,
  fetchFeishuMessageContextDetailed,
  parseFeishuTimeMs,
  type FeishuContextFetchResult,
  type FeishuContextOptions,
} from '../feishu/context.ts'
import { feishuThreadKey } from '../feishu/events.ts'
import { FeishuReceiverPool } from '../feishu/pool.ts'
import { createNativeHarnesses } from '../harness/adapters.ts'
import { closeAntigravityPools } from '../harness/antigravity-acp.ts'
import { closeCodexPools } from '../harness/codex-server.ts'
import {
  detectNativeCompactionCount,
  detectNativeSessionMeta,
  listAntigravityProjects,
  type AntigravityProjectInfo,
} from '../harness/native-sessions.ts'
import type { HarnessRegistry } from '../harness/types.ts'
import { ensureAppDirs, type AppPaths } from '../infra/paths.ts'
import { truncatePreview } from '../infra/text.ts'
import type {
  BotConfig,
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
  ScopeOverlapWarning,
  SessionDetailView,
  UpdateBotInput,
} from '../shared/types.ts'

export interface FeishuAdapterOverrides {
  reply?: typeof replyFeishuMessage
  addReaction?: typeof addFeishuReaction
  removeReaction?: typeof removeFeishuReaction
  listChats?: typeof listConnectorChats
  listMembers?: typeof listConnectorChatMembers
  fetchContext?: (
    connector: FeishuConnectorConfig,
    message: IncomingFeishuMessage,
    messageCount?: number,
    options?: FeishuContextOptions,
  ) => Promise<string | FeishuContextFetchResult>
}

export interface RuntimeEvent {
  type: 'bots_changed' | 'connectors_changed' | 'session_updated' | 'log'
  payload?: unknown
}

export class BotRuntime extends EventEmitter {
  readonly workspaces: BotWorkspaceManager
  readonly store: BotStore
  readonly connectors: FeishuConnectorStore
  readonly harnesses: HarnessRegistry
  readonly pool: FeishuReceiverPool

  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly runningControllers = new Map<string, AbortController>()
  private readonly chatNameCache = new Map<string, Map<string, string>>()
  private readonly memberNameCache = new Map<string, Map<string, string>>()
  private readonly feishuOps: Required<FeishuAdapterOverrides>
  private readonly detectCompactionCount: typeof detectNativeCompactionCount

  constructor(
    readonly paths: AppPaths,
    options?: {
      harnesses?: HarnessRegistry
      feishuOps?: FeishuAdapterOverrides
      detectCompactionCount?: typeof detectNativeCompactionCount
    },
  ) {
    super()
    ensureAppDirs(paths)
    this.workspaces = new BotWorkspaceManager(paths)
    this.store = new BotStore(paths.dbFile)
    this.connectors = new FeishuConnectorStore(paths)
    this.harnesses = options?.harnesses ?? createNativeHarnesses()
    this.detectCompactionCount = options?.detectCompactionCount ?? detectNativeCompactionCount
    this.feishuOps = {
      reply: options?.feishuOps?.reply ?? replyFeishuMessage,
      addReaction: options?.feishuOps?.addReaction ?? addFeishuReaction,
      removeReaction: options?.feishuOps?.removeReaction ?? removeFeishuReaction,
      listChats: options?.feishuOps?.listChats ?? listConnectorChats,
      listMembers: options?.feishuOps?.listMembers ?? listConnectorChatMembers,
      fetchContext: options?.feishuOps?.fetchContext ?? fetchFeishuMessageContextDetailed,
    }
    this.pool = new FeishuReceiverPool(paths, {
      onMessage: message => this.handleIncomingFeishuMessage(message, { waitForCompletion: false }),
      onStatusChange: status => this.emitEvent({ type: 'connectors_changed', payload: status }),
      onLog: entry => this.log(entry.level, entry.message, { connectorId: entry.connectorId }),
    })
  }

  private emitEvent(event: RuntimeEvent): void {
    this.emit('event', event)
  }

  log(
    level: 'info' | 'warn' | 'error',
    message: string,
    meta?: { botId?: string; connectorId?: string; sessionId?: string },
  ): RuntimeLogEntry {
    const entry = this.store.appendLog({ level, message, ...meta })
    this.emitEvent({ type: 'log', payload: entry })
    return entry
  }

  async start(): Promise<void> {
    this.store.markStaleRunningAsStopped()
    await this.reconcileFeishuPool()
  }

  async stop(): Promise<void> {
    for (const controller of this.runningControllers.values()) {
      controller.abort()
    }
    this.runningControllers.clear()
    await this.pool.stopAll()
    await Promise.allSettled([closeAntigravityPools(), closeCodexPools()])
    this.store.close()
  }

  async reconcileFeishuPool(): Promise<void> {
    const [connectors, bots] = await Promise.all([this.connectors.list(), this.workspaces.listBots()])
    const activeCounts = new Map<string, number>()
    for (const bot of bots) {
      if (bot.active && bot.feishu.connectorId) {
        activeCounts.set(bot.feishu.connectorId, (activeCounts.get(bot.feishu.connectorId) ?? 0) + 1)
      }
    }
    await this.pool.reconcile(connectors, activeCounts)
  }

  // --- Bots CRUD ---

  async listBotSummaries(): Promise<BotSummary[]> {
    const bots = await this.workspaces.listBots()
    const allOverlaps = detectScopeOverlaps(bots)
    return Promise.all(
      bots.map(async config => {
        const counts = this.store.countSessions(config.id)
        const memoryFileCount = await this.workspaces.countMemoryFiles(config.slug)
        const overlaps = allOverlaps.filter(w => w.botIds.includes(config.id))
        return {
          config,
          workspaceDir: this.workspaces.botDir(config.slug),
          memoryFileCount,
          sessionCount: counts.total,
          runningSessions: counts.running,
          overlaps,
        }
      }),
    )
  }

  async getBotSummary(id: string): Promise<BotSummary | undefined> {
    const all = await this.listBotSummaries()
    return all.find(item => item.config.id === id || item.config.slug === id)
  }

  async createBot(input: CreateBotInput): Promise<BotSummary> {
    const created = await this.workspaces.createBot(input)
    this.log('info', `创建了机器人 ${created.config.name} (${created.config.slug})`, { botId: created.config.id })
    await this.reconcileFeishuPool()
    this.emitEvent({ type: 'bots_changed' })
    return (await this.getBotSummary(created.config.id))!
  }

  private async enrichBoundTarget(target: BoundSession): Promise<BoundSession> {
    try {
      const profile = await this.harnesses.resolveProfile(target.harness, target.command, target.home)
      const detected = await detectNativeSessionMeta(profile, target.sessionId)
      if (!detected) return target
      return {
        ...target,
        ...(detected.directory ? { directory: detected.directory } : {}),
        ...(target.name?.trim() ? { name: target.name.trim() } : detected.title ? { name: detected.title } : {}),
      }
    } catch {
      return target
    }
  }

  async updateBot(id: string, input: UpdateBotInput): Promise<BotSummary> {
    let normalizedInput = input
    if (input.sessionPolicy) {
      const existing = await this.workspaces.getBotById(id)
      const effectiveProvider = input.harness?.provider ?? existing?.config.harness.provider
      const enrichedBound = input.sessionPolicy.boundSession
        ? await this.enrichBoundTarget({
            ...input.sessionPolicy.boundSession,
            ...(effectiveProvider ? { harness: effectiveProvider } : {}),
          })
        : undefined
      const rawOverrides = input.sessionPolicy.chatOverrides ?? {}
      const enrichedOverrides = Object.fromEntries(
        await Promise.all(
          Object.entries(rawOverrides).map(async ([chatId, target]) => [
            chatId,
            await this.enrichBoundTarget({
              ...target,
              ...(effectiveProvider ? { harness: effectiveProvider } : {}),
            }),
          ]),
        ),
      )
      normalizedInput = {
        ...input,
        sessionPolicy: {
          ...input.sessionPolicy,
          ...(enrichedBound ? { boundSession: enrichedBound } : {}),
          chatOverrides: enrichedOverrides,
        },
      }
    }
    const updated = await this.workspaces.updateBot(id, normalizedInput)
    this.log('info', `更新了机器人 ${updated.config.name} 配置`, { botId: updated.config.id })
    await this.reconcileFeishuPool()
    this.emitEvent({ type: 'bots_changed' })
    return (await this.getBotSummary(updated.config.id))!
  }

  async deleteBot(id: string): Promise<void> {
    const found = await this.workspaces.getBotById(id)
    if (!found) throw new Error(`Bot not found: ${id}`)
    for (const session of this.store.listSessions(found.config.id)) {
      this.stopSession(session.id)
    }
    this.store.deleteBotData(found.config.id)
    await this.workspaces.deleteBot(found.config.id)
    await this.reconcileFeishuPool()
    this.emitEvent({ type: 'bots_changed' })
  }

  // --- Harnesses & Models ---

  listHarnesses(): HarnessDescriptor[] {
    return this.harnesses.listDescriptors()
  }

  async listHarnessModels(
    provider: HarnessProvider,
    options?: { command?: string; home?: string; modelProvider?: string },
  ): Promise<HarnessModelCatalog> {
    const profile = await this.harnesses.resolveProfile(provider, options?.command, options?.home)
    return this.harnesses.models(profile, options?.modelProvider)
  }

  async validateBoundSession(bound: BoundSession): Promise<{ ok: true; title?: string; directory?: string }> {
    const profile = await this.harnesses.resolveProfile(bound.harness, bound.command, bound.home)
    const detected = await detectNativeSessionMeta(profile, bound.sessionId)
    const effectiveDirectory = detected?.directory ?? bound.directory
    await this.harnesses.checkSession(profile, bound.sessionId, effectiveDirectory ?? homedir())
    return {
      ok: true,
      ...(detected?.title ? { title: detected.title } : {}),
      ...(effectiveDirectory ? { directory: effectiveDirectory } : {}),
    }
  }

  async listAntigravityProjects(): Promise<AntigravityProjectInfo[]> {
    const profile = await this.harnesses.resolveProfile('antigravity')
    return listAntigravityProjects(profile.home)
  }

  // --- Connectors ---

  async listConnectors(): Promise<Array<FeishuConnectorConfig & { runtime: ConnectorRuntimeState }>> {
    const items = await this.connectors.list()
    return items.map(item => ({
      ...item,
      runtime: this.pool.getState(item.id) ?? {
        connectorId: item.id,
        state: 'idle',
        detail: '未启动',
        boundActiveBots: 0,
        updatedAt: item.updatedAt,
      },
    }))
  }

  async createManagedConnector(input: {
    name: string
    appId: string
    appSecret: string
    brand?: 'feishu' | 'lark'
  }): Promise<FeishuConnectorConfig> {
    const connector = await this.connectors.createManaged(input)
    this.log('info', `已接入飞书机器人 ${connector.name} (${connector.appId})`, { connectorId: connector.id })
    await this.reconcileFeishuPool()
    this.emitEvent({ type: 'connectors_changed' })
    return connector
  }

  async importExistingConnector(input: { name?: string; cli: string }): Promise<FeishuConnectorConfig> {
    const connector = await this.connectors.importExistingCli(input)
    this.log('info', `已导入飞书机器人 CLI: ${connector.name} (${connector.appId})`, { connectorId: connector.id })
    await this.reconcileFeishuPool()
    this.emitEvent({ type: 'connectors_changed' })
    return connector
  }

  async deleteConnector(id: string): Promise<void> {
    const bots = await this.workspaces.listBots()
    for (const bot of bots) {
      if (bot.feishu.connectorId === id) {
        await this.workspaces.updateBot(bot.id, {
          feishu: { ...bot.feishu, connectorId: undefined },
        })
      }
    }
    await this.connectors.remove(id)
    await this.reconcileFeishuPool()
    this.emitEvent({ type: 'connectors_changed' })
    this.emitEvent({ type: 'bots_changed' })
  }

  async updateConnectorOwner(id: string, openId: string | null, name?: string | null): Promise<FeishuConnectorConfig> {
    const updated = await this.connectors.updateOwner(id, openId, name)
    this.log(
      'info',
      updated.defaultOwnerOpenId
        ? `已更新飞书连接器 ${updated.name} 默认 Owner：${updated.defaultOwnerName || updated.defaultOwnerOpenId}`
        : `已清除飞书连接器 ${updated.name} 默认 Owner`,
      { connectorId: updated.id },
    )
    this.emitEvent({ type: 'connectors_changed' })
    return updated
  }

  async fetchConnectorChats(connectorId: string): Promise<FeishuChatItem[]> {
    const connector = await this.connectors.get(connectorId)
    if (!connector) throw new Error(`Connector not found: ${connectorId}`)
    const chats = await this.feishuOps.listChats(connector)
    const map = new Map<string, string>()
    for (const chat of chats) map.set(chat.chatId, chat.name)
    this.chatNameCache.set(connectorId, map)
    return chats
  }

  async fetchConnectorChatMembers(connectorId: string, chatId: string): Promise<FeishuMemberItem[]> {
    const connector = await this.connectors.get(connectorId)
    if (!connector) throw new Error(`Connector not found: ${connectorId}`)
    const members = await this.feishuOps.listMembers(connector, chatId)
    const map = this.memberNameCache.get(connectorId) ?? new Map<string, string>()
    for (const member of members) map.set(member.openId, member.name)
    this.memberNameCache.set(connectorId, map)
    return members
  }

  async startConnectorSetupListener(connectorId: string): Promise<void> {
    const connector = await this.connectors.get(connectorId)
    if (!connector) throw new Error(`Connector not found: ${connectorId}`)
    await this.pool.startSetupListener(connector)
  }

  async stopConnectorSetupListener(connectorId: string): Promise<void> {
    await this.pool.stopSetupListener(connectorId)
    await this.reconcileFeishuPool()
  }

  // --- Sessions ---

  listBotSessions(botId: string, query?: { search?: string; status?: string }): BotSessionRecord[] {
    return this.store.listSessions(botId, query)
  }

  listBotSessionsPage(
    botId: string,
    query?: { search?: string; status?: string; page?: number; pageSize?: number },
  ): { sessions: BotSessionRecord[]; total: number; page: number; pageSize: number; totalPages: number } {
    return this.store.listSessionsPage(botId, query)
  }

  async deleteSession(
    sessionRecordId: string,
    options?: { deleteNative?: boolean },
  ): Promise<{ deleted: boolean; nativeDeleted: boolean; deletedPaths: string[]; warning?: string }> {
    const existing = this.store.getSessionById(sessionRecordId)
    if (!existing) return { deleted: false, nativeDeleted: false, deletedPaths: [] }
    if (existing.bound) {
      throw new Error('绑定会话不允许删除')
    }
    this.stopSession(sessionRecordId)

    let nativeDeleted = false
    let deletedPaths: string[] = []
    let warning: string | undefined

    if (options?.deleteNative && existing.nativeSessionId) {
      const bot = await this.workspaces.getBotById(existing.botId)
      const command = bot?.config.harness.provider === existing.harness ? bot.config.harness.command : undefined
      const home = bot?.config.harness.provider === existing.harness ? bot.config.harness.home : undefined
      try {
        const profile = await this.harnesses.resolveProfile(existing.harness, command, home)
        const nativeResult = await this.harnesses.deleteSession(profile, existing.nativeSessionId, existing.directory)
        deletedPaths = nativeResult.deletedPaths
        nativeDeleted = deletedPaths.length > 0
        warning = nativeResult.warning
      } catch (error) {
        warning = error instanceof Error ? error.message : String(error)
        this.log('warn', `删除本机原生会话文件失败 (${existing.harness}/${existing.nativeSessionId}): ${warning}`, {
          botId: existing.botId,
          sessionId: existing.id,
        })
      }
    }

    const deleted = this.store.deleteSession(sessionRecordId)
    if (!deleted) return { deleted: false, nativeDeleted, deletedPaths, ...(warning ? { warning } : {}) }

    this.log(
      'info',
      nativeDeleted
        ? `已删除会话记录及本机原生会话文件：${deleted.title} (${deletedPaths.length} 项)`
        : `已删除会话记录：${deleted.title}`,
      { botId: deleted.botId, sessionId: deleted.id },
    )
    this.emitEvent({ type: 'session_updated', payload: { botId: deleted.botId, sessionId: deleted.id } })
    this.emitEvent({ type: 'bots_changed' })
    return { deleted: true, nativeDeleted, deletedPaths, ...(warning ? { warning } : {}) }
  }

  async getSessionDetail(
    sessionRecordId: string,
    options?: { includeNative?: boolean },
  ): Promise<SessionDetailView | undefined> {
    const session = this.store.getSessionById(sessionRecordId)
    if (!session) return undefined
    const turns = this.store.listTurns(sessionRecordId)
    let nativeHistory: SessionDetailView['nativeHistory']

    if (options?.includeNative && session.nativeSessionId) {
      const bot = await this.workspaces.getBotById(session.botId)
      const command = bot?.config.harness.provider === session.harness ? bot.config.harness.command : undefined
      const home = bot?.config.harness.provider === session.harness ? bot.config.harness.home : undefined
      try {
        const profile = await this.harnesses.resolveProfile(session.harness, command, home)
        nativeHistory = await this.harnesses.preview(profile, session.nativeSessionId, session.directory)
      } catch (error) {
        nativeHistory = {
          running: session.status === 'running',
          messages: [],
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    return { session, turns, ...(nativeHistory ? { nativeHistory } : {}) }
  }

  stopSession(sessionRecordId: string): boolean {
    const controller = this.runningControllers.get(sessionRecordId)
    if (!controller) return false
    controller.abort()
    this.store.updateSession(sessionRecordId, { status: 'stopped' })
    this.emitEvent({ type: 'session_updated', payload: { sessionId: sessionRecordId } })
    return true
  }

  resyncSessionContext(sessionRecordId: string): boolean {
    const session = this.store.getSessionById(sessionRecordId)
    if (!session) return false
    const ok = this.store.resetSessionContextHashes(sessionRecordId)
    if (ok) {
      this.log('info', `已标记会话「${session.title}」在下一轮重新同步完整 Bot 上下文`, {
        botId: session.botId,
        sessionId: session.id,
      })
      this.emitEvent({ type: 'session_updated', payload: { botId: session.botId, sessionId: session.id } })
    }
    return ok
  }

  listScopeOverlaps(): Promise<ScopeOverlapWarning[]> {
    return this.workspaces.listBots().then(bots => detectScopeOverlaps(bots))
  }

  // --- Feishu Message Routing & Execution ---

  /**
   * Session binding priority:
   * 1. Group-specific bound session (`chatOverrides[chatId]`)
   * 2. Bot-level bound session (`mode === 'bound' && boundSession`)
   * 3. New isolated session per Feishu thread (`undefined`)
   */
  private resolveBoundTarget(
    bot: BotConfig,
    chatId: string,
  ): { scope: 'group' | 'bot'; target: BoundSession } | undefined {
    const override = bot.sessionPolicy.chatOverrides[chatId]
    if (override) return { scope: 'group', target: override }
    if (bot.sessionPolicy.mode === 'bound' && bot.sessionPolicy.boundSession) {
      return { scope: 'bot', target: bot.sessionPolicy.boundSession }
    }
    return undefined
  }

  private resolveChatName(bot: BotConfig, connectorId: string, chatId: string, chatType: 'p2p' | 'group'): string {
    if (chatType === 'p2p') return '私聊'
    const fromRule = bot.feishu.groups.find(g => g.chatId === chatId)?.name
    if (fromRule) return fromRule
    return this.chatNameCache.get(connectorId)?.get(chatId) ?? chatId
  }

  private resolveUserName(
    bot: BotConfig,
    connector: FeishuConnectorConfig,
    openId: string,
    fallback?: string,
  ): string {
    if (fallback) return fallback
    if (bot.feishu.whoCanAsk.ownerOpenId === openId && bot.feishu.whoCanAsk.ownerName) {
      return bot.feishu.whoCanAsk.ownerName
    }
    if (connector.defaultOwnerOpenId === openId && connector.defaultOwnerName) {
      return connector.defaultOwnerName
    }
    const wl = bot.feishu.whoCanAsk.whitelist.find(u => u.openId === openId)?.name
    if (wl) return wl
    return this.memberNameCache.get(connector.id)?.get(openId) ?? openId
  }

  /** Public so integration tests can inject Feishu messages directly without a live Feishu socket. */
  async handleIncomingFeishuMessage(
    message: IncomingFeishuMessage,
    options?: { waitForCompletion?: boolean },
  ): Promise<void> {
    const waitForCompletion = options?.waitForCompletion ?? true
    let connector = await this.connectors.get(message.connectorId)
    if (!connector) return

    const bots = await this.workspaces.listBots()

    // First-DM auto-claim: when a connector has no default owner yet, the first user who DMs it claims ownership automatically.
    if (
      message.chatType === 'p2p' &&
      message.senderType === 'user' &&
      message.senderOpenId !== message.botOpenId &&
      !connector.defaultOwnerOpenId
    ) {
      const needsOwner = bots.some(
        bot =>
          bot.active &&
          bot.feishu.connectorId === connector!.id &&
          bot.feishu.allowDm &&
          bot.feishu.whoCanAsk.mode !== 'anyone' &&
          !bot.feishu.whoCanAsk.ownerOpenId.trim(),
      )
      if (needsOwner) {
        connector = await this.connectors.updateOwner(connector.id, message.senderOpenId, message.senderName)
        this.log(
          'info',
          `已通过首次私聊自动认领飞书连接器 ${connector.name} 默认 Owner: ${message.senderOpenId}`,
          { connectorId: connector.id },
        )
        this.emitEvent({ type: 'connectors_changed' })
      }
    }

    const matchedBots: Array<{ bot: BotConfig; existingSession?: BotSessionRecord }> = []

    const threadKey = feishuThreadKey(message.chatId, message.rootId, message.messageId)
    const incomingThreadRefs = [message.threadId, message.rootId, message.parentId]
    const rejections: string[] = []
    for (const bot of bots) {
      if (bot.feishu.connectorId !== message.connectorId) continue
      const existingSession =
        this.store.getSessionByThread(bot.id, threadKey) ??
        this.store.findSessionByThreadRefs(bot.id, message.chatId, incomingThreadRefs)
      const decision = evaluateScope(bot, message, Boolean(existingSession), connector.defaultOwnerOpenId)
      if (decision.accepted) {
        matchedBots.push({ bot, existingSession })
      } else {
        rejections.push(`${bot.name}: ${decision.reason}`)
      }
    }

    if (matchedBots.length === 0) {
      if (rejections.length > 0 && (message.mentionedBot || message.chatType === 'p2p')) {
        this.log(
          'warn',
          `收到飞书消息 (chat=${message.chatId}, sender=${message.senderOpenId}) 未触发任何 Bot：${rejections.join('; ')}`,
          { connectorId: message.connectorId },
        )
      }
      return
    }

    await Promise.all(
      matchedBots.map(async ({ bot, existingSession }) => {
        if (!this.store.claimMessage(bot.id, message.messageId)) return
        await this.enqueueBotMessage(bot, connector, message, threadKey, existingSession, waitForCompletion)
      }),
    )
  }

  private async enqueueBotMessage(
    bot: BotConfig,
    connector: FeishuConnectorConfig,
    message: IncomingFeishuMessage,
    threadKey: string,
    existingSession: BotSessionRecord | undefined,
    waitForCompletion: boolean,
  ): Promise<void> {
    const botDir = this.workspaces.botDir(bot.slug)
    const resolvedBinding = this.resolveBoundTarget(bot, message.chatId)
    const boundTarget = resolvedBinding?.target
    const chatName = this.resolveChatName(bot, connector.id, message.chatId, message.chatType)
    const senderName = this.resolveUserName(bot, connector, message.senderOpenId, message.senderName)

    let sessionRecord: BotSessionRecord | undefined
    if (boundTarget) {
      // Bound session: always honor the currently configured group/bot binding so all turns share one record.
      const enrichedTarget = await this.enrichBoundTarget(boundTarget)
      const effectiveDir = enrichedTarget.directory ?? bot.boundProject ?? botDir
      const boundThreadKey = `bound:${enrichedTarget.harness}:${enrichedTarget.sessionId}`
      sessionRecord = this.store.getSessionByThread(bot.id, boundThreadKey)
      if (sessionRecord && sessionRecord.directory !== effectiveDir) {
        sessionRecord = this.store.updateSession(sessionRecord.id, { directory: effectiveDir }) ?? sessionRecord
      }
      if (!sessionRecord) {
        const boundLabel = enrichedTarget.name?.trim()
        const sessionTitle =
          resolvedBinding.scope === 'group'
            ? boundLabel
              ? `群绑定 · ${chatName} (${boundLabel})`
              : `群绑定会话 · ${chatName}`
            : boundLabel
              ? `Bot 绑定 · ${boundLabel}`
              : `Bot 绑定会话 · ${bot.name}`
        sessionRecord = this.store.createSession({
          botId: bot.id,
          source: 'feishu',
          connectorId: connector.id,
          chatId: message.chatId,
          chatName,
          chatType: message.chatType,
          threadKey: boundThreadKey,
          rootMessageId: message.rootId ?? message.messageId,
          title: sessionTitle,
          originUserId: message.senderOpenId,
          originUserName: senderName,
          harness: enrichedTarget.harness,
          model: bot.harness.provider === enrichedTarget.harness ? bot.harness.model : undefined,
          reasoningEffort: bot.harness.provider === enrichedTarget.harness ? bot.harness.reasoningEffort : undefined,
          permissionMode: bot.permissionMode,
          directory: effectiveDir,
          nativeSessionId: enrichedTarget.sessionId,
          bound: true,
          status: 'idle',
          turnCount: 0,
          lastMessagePreview: truncatePreview(message.text),
        })
      }
    } else if (existingSession && !existingSession.bound) {
      sessionRecord = existingSession
    }

    if (!sessionRecord) {
      sessionRecord = this.store.createSession({
        botId: bot.id,
        source: 'feishu',
        connectorId: connector.id,
        chatId: message.chatId,
        chatName,
        chatType: message.chatType,
        threadKey,
        rootMessageId: message.rootId ?? message.messageId,
        title: truncatePreview(message.text, 48) || chatName,
        originUserId: message.senderOpenId,
        originUserName: senderName,
        harness: bot.harness.provider,
        model: bot.harness.model,
        reasoningEffort: bot.harness.reasoningEffort,
        permissionMode: bot.permissionMode,
        directory: bot.boundProject || botDir,
        bound: false,
        status: 'idle',
        turnCount: 0,
        lastMessagePreview: truncatePreview(message.text),
      })
    }

    // Remember all Feishu thread references for this message so follow-ups inside the Thread
    // (even without @mention, and even on group/bot-bound sessions) are recognized automatically.
    this.store.recordThreadRefs(bot.id, message.chatId, sessionRecord.id, [
      message.messageId,
      message.rootId,
      message.parentId,
      message.threadId,
    ])

    const turn = this.store.createTurn({
      sessionRecordId: sessionRecord.id,
      botId: bot.id,
      feishuMessageId: message.messageId,
      senderOpenId: message.senderOpenId,
      senderName,
      userText: message.text,
      status: 'queued',
    })
    this.emitEvent({ type: 'session_updated', payload: { botId: bot.id, sessionId: sessionRecord.id } })

    // Initial state reaction: immediately mark received/processing upon acceptance (without blocking intake).
    const initialReactionPromise = this.feishuOps
      .addReaction(connector, message.messageId, 'Typing')
      .catch(() => undefined)

    // Bound sessions share a queue per native session ID; isolated sessions always use their stable sessionRecord.id
    // so rapid follow-ups in the same thread stay serialized even if nativeSessionId is populated mid-turn.
    const queueKey =
      sessionRecord.bound && sessionRecord.nativeSessionId
        ? `${sessionRecord.harness}:${sessionRecord.nativeSessionId}`
        : sessionRecord.id
    const previous = this.sessionQueues.get(queueKey) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(() =>
        this.executeTurn(bot.id, connector, sessionRecord!.id, turn.id, message, boundTarget, initialReactionPromise),
      )
      .finally(() => {
        if (this.sessionQueues.get(queueKey) === next) {
          this.sessionQueues.delete(queueKey)
        }
      })
    this.sessionQueues.set(queueKey, next)
    if (waitForCompletion) {
      await next
    } else {
      void next.catch(error => {
        this.log('error', `会话队列执行异常: ${error instanceof Error ? error.message : String(error)}`, {
          botId: bot.id,
          connectorId: connector.id,
          sessionId: sessionRecord!.id,
        })
      })
    }
  }

  private formatBoundScopeSwitchNote(
    priorState: SessionContextState | undefined,
    message: IncomingFeishuMessage,
    scopeKey: string,
    hasPriorScopeCursor: boolean,
    sessionRecordId: string,
  ): string | undefined {
    if (!priorState?.lastChatId || !priorState.lastScopeKey) return undefined
    const formatScope = (key: string) => (key === 'main' ? 'main chat' : `thread ${key.slice('thread:'.length)}`)

    if (priorState.lastChatId !== message.chatId) {
      const prevLabel = priorState.lastChatName ? `"${priorState.lastChatName}"` : priorState.lastChatId
      return `switched from ${prevLabel}`
    }

    if (priorState.lastScopeKey === scopeKey) return undefined

    // Direct continuation: Turn 1 in main chat (om_100) turned into a reply thread (rootId=om_100) on Turn 2.
    if (priorState.lastScopeKey === 'main' && message.rootId) {
      const completedTurns = this.store.listTurns(sessionRecordId).filter(t => t.status === 'completed')
      const lastCompleted = completedTurns.at(-1)
      if (lastCompleted && lastCompleted.feishuMessageId === message.rootId) {
        return undefined
      }
    }

    if (scopeKey === 'main') {
      return `main chat — switched from ${formatScope(priorState.lastScopeKey)}`
    }
    if (hasPriorScopeCursor) {
      return `switched back to ${formatScope(scopeKey)} from ${formatScope(priorState.lastScopeKey)}`
    }
    return `switched from ${formatScope(priorState.lastScopeKey)}`
  }

  private async executeTurn(
    botId: string,
    connector: FeishuConnectorConfig,
    sessionRecordId: string,
    turnId: string,
    message: IncomingFeishuMessage,
    boundTarget: BoundSession | undefined,
    initialReactionPromise: Promise<string | undefined>,
  ): Promise<void> {
    const foundBot = await this.workspaces.getBotById(botId)
    const session = this.store.getSessionById(sessionRecordId)
    if (!foundBot || !session) {
      const initialReactionId = await initialReactionPromise
      if (initialReactionId) {
        await this.feishuOps.removeReaction(connector, message.messageId, initialReactionId)
      }
      return
    }
    const { config: bot, dir: botDir } = foundBot

    if (!bot.active) {
      const initialReactionId = await initialReactionPromise
      if (initialReactionId) {
        await this.feishuOps.removeReaction(connector, message.messageId, initialReactionId)
      }
      this.store.updateTurn(turnId, {
        status: 'stopped',
        error: 'Bot is paused',
        completedAt: new Date().toISOString(),
      })
      return
    }

    const controller = new AbortController()
    this.runningControllers.set(sessionRecordId, controller)
    this.store.updateSession(sessionRecordId, {
      status: 'running',
      lastError: undefined,
      lastMessagePreview: truncatePreview(message.text),
    })
    this.store.updateTurn(turnId, { status: 'running' })
    this.emitEvent({ type: 'session_updated', payload: { botId, sessionId: sessionRecordId } })

    try {
      const targetHarness = session.harness
      const command =
        boundTarget?.command ?? (bot.harness.provider === targetHarness ? bot.harness.command : undefined)
      const home = boundTarget?.home ?? (bot.harness.provider === targetHarness ? bot.harness.home : undefined)
      const profile = await this.harnesses.resolveProfile(targetHarness, command, home)

      const priorContextState = this.store.getSessionContextState(sessionRecordId)
      const scopeKey = feishuContextScopeKey(message)
      const existingCursor = this.store.getSessionChatCursor(sessionRecordId, message.chatId, scopeKey)
      const currentChatName = this.resolveChatName(bot, connector.id, message.chatId, message.chatType)

      const [snapshot, rawContextResult, currentCompactionCount] = await Promise.all([
        this.workspaces.buildInstructionSnapshot(bot, botDir, connector.cli),
        this.feishuOps
          .fetchContext(connector, message, bot.feishu.contextMessageCount, existingCursor ? { cursor: existingCursor } : undefined)
          .catch(() => ''),
        session.nativeSessionId
          ? this.detectCompactionCount(profile, session.nativeSessionId, session.directory).catch(() => 0)
          : Promise.resolve(0),
      ])

      const fallbackAtMs = parseFeishuTimeMs(message.createTime)
      const contextResult: FeishuContextFetchResult =
        typeof rawContextResult === 'string'
          ? {
              text: rawContextResult,
              latestMessageId: message.messageId,
              ...(fallbackAtMs !== undefined ? { latestAtMs: fallbackAtMs } : {}),
              seenMessageIds: [message.messageId],
            }
          : rawContextResult

      const isFreshNativeSession = !session.bound && !session.nativeSessionId
      const rebuildsSystemPromptOnResume = targetHarness === 'claude' || targetHarness === 'dsh'
      const compactedSinceLastTurn = Boolean(priorContextState && currentCompactionCount > priorContextState.compactionCount)
      const manualResyncRequested = Boolean(priorContextState && !priorContextState.rulesHash)

      let harnessInstructions: string | undefined
      let promptContextBlock: string | undefined
      let nextInitialSystemInstructions: string | undefined

      if (isFreshNativeSession) {
        // Scenario 1 (isolated) Turn 1: deliver full static instructions natively.
        harnessInstructions = snapshot.fullText
        nextInitialSystemInstructions = rebuildsSystemPromptOnResume ? snapshot.fullText : undefined
      } else if (!priorContextState) {
        // Scenario 2 (bound) Turn 1 (or pre-upgrade resumed session): Scheme A bridge context in user prompt
        // so existing session system prompt & KV Cache remain 100% intact.
        harnessInstructions = undefined
        promptContextBlock = snapshot.bridgeText
        nextInitialSystemInstructions = undefined
      } else if (compactedSinceLastTurn) {
        // Underlying session was compacted since the last Feishu turn: automatically re-inject full Bot context
        // in the user prompt so SOUL.md, MEMORY.md, guardrails, and Feishu CLI rules survive compaction.
        this.log(
          'info',
          `检测到原生会话已发生上下文压缩 (${priorContextState.compactionCount} → ${currentCompactionCount})，本轮自动重注完整 Bot 上下文`,
          { botId, sessionId: sessionRecordId },
        )
        harnessInstructions = rebuildsSystemPromptOnResume ? priorContextState.initialSystemInstructions : undefined
        const header = session.bound
          ? '[Context compacted — preserve all existing project summary in this session. Refreshing your Feishu bridge rules, SOUL.md, and MEMORY.md:]'
          : '[Context compacted — refreshing your standing Bot rules, SOUL.md, and MEMORY.md so they remain intact:]'
        promptContextBlock = `${header}\n\n${snapshot.fullText}`
        nextInitialSystemInstructions = priorContextState.initialSystemInstructions
      } else if (manualResyncRequested) {
        harnessInstructions = rebuildsSystemPromptOnResume ? priorContextState.initialSystemInstructions : undefined
        promptContextBlock = session.bound
          ? snapshot.bridgeText
          : `[Bot Context Refresh — your current standing rules, SOUL.md, and MEMORY.md follow:]\n\n${snapshot.fullText}`
        nextInitialSystemInstructions = priorContextState.initialSystemInstructions
      } else {
        // Turn 2+ for both Scenario 1 and Scenario 2: preserve system prompt prefix and only tail-append diffs.
        harnessInstructions = rebuildsSystemPromptOnResume ? priorContextState.initialSystemInstructions : undefined
        promptContextBlock = buildInstructionDelta(priorContextState, snapshot)
        nextInitialSystemInstructions = priorContextState.initialSystemInstructions
      }

      const senderLabel = this.resolveUserName(bot, connector, message.senderOpenId, message.senderName)
      const metaParts = [
        `chat_id=${message.chatId}`,
        `message_id=${message.messageId}`,
        ...(message.threadId ? [`thread_id=${message.threadId}`] : []),
        ...(message.rootId ? [`root_id=${message.rootId}`] : []),
        ...(message.parentId ? [`parent_id=${message.parentId}`] : []),
      ]
      const switchNote = session.bound
        ? this.formatBoundScopeSwitchNote(priorContextState, message, scopeKey, Boolean(existingCursor), sessionRecordId)
        : undefined
      const switchSuffix = switchNote ? ` (${switchNote})` : ''
      const chatContext =
        message.chatType === 'p2p'
          ? `[Feishu DM${switchSuffix} from ${senderLabel} | ${metaParts.join(', ')}]`
          : `[Feishu Group "${currentChatName}"${switchSuffix} from ${senderLabel} | ${metaParts.join(', ')}]`
      const wrappedContext = wrapUntrustedHistory(contextResult.text, bot.guardrails.isolateUntrustedHistory)

      let prompt: string
      if (promptContextBlock || wrappedContext) {
        const parts: string[] = []
        if (promptContextBlock) parts.push(promptContextBlock)
        parts.push(chatContext)
        if (wrappedContext) parts.push(wrappedContext)
        parts.push(`[Current User Message]\n${message.text}`)
        prompt = parts.join('\n\n')
      } else {
        prompt = `${chatContext}\n${message.text}`
      }

      const result = await this.harnesses.runTurn({
        profile,
        directory: session.directory,
        ...(bot.harness.provider === targetHarness && bot.harness.project ? { project: bot.harness.project } : {}),
        ...(session.nativeSessionId ? { sessionId: session.nativeSessionId } : {}),
        model:
          bot.harness.provider === targetHarness
            ? {
                ...(bot.harness.modelProvider ? { provider: bot.harness.modelProvider } : {}),
                ...(bot.harness.model ? { model: bot.harness.model } : {}),
                ...(bot.harness.reasoningEffort ? { reasoningEffort: bot.harness.reasoningEffort } : {}),
              }
            : undefined,
        permissionMode: bot.permissionMode,
        ...(harnessInstructions ? { instructions: harnessInstructions } : {}),
        prompt,
        signal: controller.signal,
        log: msg => this.log('info', msg, { botId, sessionId: sessionRecordId }),
        onSession: nativeId => {
          this.store.updateSession(sessionRecordId, { nativeSessionId: nativeId })
          this.emitEvent({ type: 'session_updated', payload: { botId, sessionId: sessionRecordId } })
        },
      })

      let replyText = result.text || '（已完成处理）'
      if (bot.guardrails.redactOutboundSecrets) {
        const sanitized = sanitizeOutboundReply(replyText)
        if (sanitized.redactedCount > 0) {
          replyText = sanitized.text
          this.log(
            'warn',
            `出站安全护栏已自动脱敏 ${sanitized.redactedCount} 处敏感信息 (${sanitized.categories.join(', ')})`,
            { botId, connectorId: connector.id, sessionId: sessionRecordId },
          )
        }
      }
      const { replyMessageId, replyThreadId } = await this.feishuOps.reply(connector, message.messageId, replyText, turnId)
      this.store.recordThreadRefs(botId, message.chatId, sessionRecordId, [replyMessageId, replyThreadId])

      // Commit context hashes & chat cursor only after turn execution succeeded so failed turns retry cleanly.
      this.store.upsertSessionContextState({
        sessionRecordId,
        rulesHash: snapshot.rulesHash,
        soulHash: snapshot.soulHash,
        memoryHash: snapshot.memoryHash,
        memoryText: snapshot.memoryText,
        topicsHash: snapshot.topicsHash,
        topicsSnapshot: snapshot.topicsSnapshot,
        initialSystemInstructions: nextInitialSystemInstructions,
        compactionCount: Math.max(currentCompactionCount, priorContextState?.compactionCount ?? 0),
        lastChatId: message.chatId,
        lastChatName: currentChatName,
        lastScopeKey: scopeKey,
      })

      const nextSeenIds = [
        ...(existingCursor?.seenIds ?? []),
        ...contextResult.seenMessageIds,
        message.messageId,
        ...(replyMessageId ? [replyMessageId] : []),
      ]
      const candidateTimes = [existingCursor?.lastSeenAtMs, contextResult.latestAtMs, fallbackAtMs].filter(
        (t): t is number => typeof t === 'number' && Number.isFinite(t),
      )
      const nextLastSeenAtMs = candidateTimes.length > 0 ? Math.max(...candidateTimes) : undefined
      const nextLastSeenMessageId = replyMessageId || contextResult.latestMessageId || message.messageId

      this.store.upsertSessionChatCursor({
        sessionRecordId,
        chatId: message.chatId,
        scopeKey,
        lastSeenMessageId: nextLastSeenMessageId,
        ...(nextLastSeenAtMs !== undefined ? { lastSeenAtMs: nextLastSeenAtMs } : {}),
        seenIds: nextSeenIds,
      })

      // When replying to a main-chat/DM message, Feishu turns that message into a thread root on follow-ups.
      // Seed the new thread scope cursor so Turn 2 inside that reply thread does not re-fetch Turn 1.
      if (scopeKey === 'main') {
        const seededThreadKey = `thread:${message.messageId}`
        if (!this.store.getSessionChatCursor(sessionRecordId, message.chatId, seededThreadKey)) {
          this.store.upsertSessionChatCursor({
            sessionRecordId,
            chatId: message.chatId,
            scopeKey: seededThreadKey,
            lastSeenMessageId: nextLastSeenMessageId,
            ...(nextLastSeenAtMs !== undefined ? { lastSeenAtMs: nextLastSeenAtMs } : {}),
            seenIds: [message.messageId, ...(replyMessageId ? [replyMessageId] : [])],
          })
        }
        if (replyThreadId && replyThreadId !== message.messageId) {
          const altThreadKey = `thread:${replyThreadId}`
          if (!this.store.getSessionChatCursor(sessionRecordId, message.chatId, altThreadKey)) {
            this.store.upsertSessionChatCursor({
              sessionRecordId,
              chatId: message.chatId,
              scopeKey: altThreadKey,
              lastSeenMessageId: nextLastSeenMessageId,
              ...(nextLastSeenAtMs !== undefined ? { lastSeenAtMs: nextLastSeenAtMs } : {}),
              seenIds: [message.messageId, ...(replyMessageId ? [replyMessageId] : [])],
            })
          }
        }
      }

      const latest = this.store.getSessionById(sessionRecordId)
      this.store.updateSession(sessionRecordId, {
        nativeSessionId: result.sessionId,
        status: 'completed',
        lastError: undefined,
        turnCount: (latest?.turnCount ?? 0) + 1,
        lastMessagePreview: truncatePreview(replyText),
      })
      this.store.updateTurn(turnId, {
        status: 'completed',
        assistantText: replyText,
        replyMessageId,
        completedAt: new Date().toISOString(),
      })
      await this.feishuOps.addReaction(connector, message.messageId, 'DONE')
    } catch (error) {
      const aborted = controller.signal.aborted
      const errMsg = error instanceof Error ? error.message : String(error)
      this.store.updateSession(sessionRecordId, {
        status: aborted ? 'stopped' : 'failed',
        lastError: errMsg,
      })
      this.store.updateTurn(turnId, {
        status: aborted ? 'stopped' : 'failed',
        error: errMsg,
        completedAt: new Date().toISOString(),
      })
      this.log(aborted ? 'warn' : 'error', `会话执行${aborted ? '已停止' : '失败'}: ${errMsg}`, {
        botId,
        sessionId: sessionRecordId,
      })
      if (!aborted) {
        await this.feishuOps
          .reply(connector, message.messageId, `⚠️ 执行失败：${errMsg}`, `${turnId}-err`)
          .catch(() => {})
      }
    } finally {
      this.runningControllers.delete(sessionRecordId)
      const initialReactionId = await initialReactionPromise
      if (initialReactionId) {
        await this.feishuOps.removeReaction(connector, message.messageId, initialReactionId)
      }
      this.emitEvent({ type: 'session_updated', payload: { botId, sessionId: sessionRecordId } })
    }
  }
}
