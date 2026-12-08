import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { z } from 'zod'
import { tryExecutable } from '../infra/executable.ts'
import type {
  HarnessDescriptor,
  HarnessModelCatalog,
  HarnessProvider,
  PermissionMode,
  PreviewMessage,
} from '../shared/types.ts'

export interface ResolvedProfile {
  provider: HarnessProvider
  command: string
  home: string
  revision: string
}

export interface ModelSelection {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export interface TurnRequest {
  profile: ResolvedProfile
  directory: string
  project?: string
  sessionId?: string
  model?: ModelSelection
  permissionMode: PermissionMode
  instructions?: string
  prompt: string
  signal: AbortSignal
  log?: (message: string) => void
  onSession: (nativeSessionId: string) => void
}

export interface TurnResult {
  sessionId: string
  text: string
}

export interface HistoryView {
  running: boolean
  messages: PreviewMessage[]
  truncated?: boolean
  nativeUrl?: string
  resumeCommand?: string
}

export class ProcessNotStarted extends Error {}
export class SessionBusyError extends Error {}
export class NativeSessionUnavailable extends Error {}
export class NativeSessionMissing extends NativeSessionUnavailable {}

export interface NativeDeleteResult {
  deletedPaths: string[]
  warning?: string
}

export interface HarnessAdapter {
  id: HarnessProvider
  label: string
  defaultCommand: string
  defaultHome: string
  homeVariable: string
  sessionIdSchema: z.ZodType<string>
  modelOptions?: { provider?: 'optional' | 'required' }
  separateInstructions?: boolean
  models?(profile: ResolvedProfile, provider?: string): Promise<HarnessModelCatalog>
  checkSession?(profile: ResolvedProfile, id: string, directory: string): Promise<void>
  deleteSession?(profile: ResolvedProfile, id: string, directory: string): Promise<NativeDeleteResult>
  run(turn: TurnRequest): Promise<string>
  preview(profile: ResolvedProfile, id: string, directory: string, busy: boolean): Promise<HistoryView>
}

export class HarnessRegistry {
  private readonly adapters = new Map<HarnessProvider, HarnessAdapter>()
  private readonly activeSessions = new Set<string>()
  private readonly modelCache = new Map<string, { expires: number; promise: Promise<HarnessModelCatalog> }>()

  constructor(adapters: readonly HarnessAdapter[]) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.id, adapter)
    }
  }

  listDescriptors(): HarnessDescriptor[] {
    return [...this.adapters.values()].map(adapter => {
      const resolvedCommand = tryExecutable(adapter.defaultCommand)
      return {
        id: adapter.id,
        label: adapter.label,
        defaultCommand: adapter.defaultCommand,
        defaultHome: adapter.defaultHome,
        homeVariable: adapter.homeVariable,
        available: Boolean(resolvedCommand),
        ...(resolvedCommand ? { resolvedCommand } : {}),
        ...(adapter.modelOptions ? { modelOptions: adapter.modelOptions } : {}),
      }
    })
  }

  get(id: HarnessProvider): HarnessAdapter {
    const adapter = this.adapters.get(id)
    if (!adapter) throw new Error(`Unknown harness: ${id}`)
    return adapter
  }

  async resolveProfile(provider: HarnessProvider, command?: string, customHome?: string): Promise<ResolvedProfile> {
    const adapter = this.get(provider)
    const cmd = command?.trim() || adapter.defaultCommand
    const configuredHome = customHome?.trim() || process.env[adapter.homeVariable] || join(homedir(), adapter.defaultHome)
    const home = await realpath(configuredHome).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return configuredHome
      throw error
    })
    return {
      provider,
      command: cmd,
      home,
      revision: `${provider}:${cmd}:${home}`,
    }
  }

  private sessionKey(profile: ResolvedProfile, id: string): string {
    return `${profile.provider}:${profile.home}:${id}`
  }

  isBusy(profile: ResolvedProfile, id: string): boolean {
    return this.activeSessions.has(this.sessionKey(profile, id))
  }

  async models(profile: ResolvedProfile, modelProvider?: string): Promise<HarnessModelCatalog> {
    const adapter = this.get(profile.provider)
    if (!adapter.models) return { models: [] }
    const now = Date.now()
    for (const [k, entry] of this.modelCache) {
      if (entry.expires <= now) this.modelCache.delete(k)
    }
    const cacheKey = `${profile.revision}:${modelProvider ?? ''}`
    const cached = this.modelCache.get(cacheKey)
    if (cached) return cached.promise

    const promise = adapter.models(profile, modelProvider).catch(error => {
      this.modelCache.delete(cacheKey)
      throw error
    })
    this.modelCache.set(cacheKey, { expires: now + 60_000, promise })
    return promise
  }

  async checkSession(profile: ResolvedProfile, id: string, directory: string): Promise<void> {
    const adapter = this.get(profile.provider)
    const validId = adapter.sessionIdSchema.parse(id)
    if (adapter.checkSession) {
      await adapter.checkSession(profile, validId, directory)
    }
  }

  async preview(profile: ResolvedProfile, id: string, directory: string): Promise<HistoryView> {
    const adapter = this.get(profile.provider)
    const validId = adapter.sessionIdSchema.parse(id)
    return adapter.preview(profile, validId, directory, this.isBusy(profile, validId))
  }

  async deleteSession(profile: ResolvedProfile, id: string, directory: string): Promise<NativeDeleteResult> {
    const adapter = this.get(profile.provider)
    const validId = adapter.sessionIdSchema.parse(id)
    if (!adapter.deleteSession) {
      return { deletedPaths: [], warning: `${adapter.label} 暂不支持删除本机原生会话文件` }
    }
    return adapter.deleteSession(profile, validId, directory)
  }

  async runTurn(request: Omit<TurnRequest, 'signal'> & { signal: AbortSignal; timeoutMs?: number }): Promise<TurnResult> {
    const adapter = this.get(request.profile.provider)
    const requestedSessionId = request.sessionId ? adapter.sessionIdSchema.parse(request.sessionId) : undefined
    let activeKey = requestedSessionId ? this.sessionKey(request.profile, requestedSessionId) : undefined
    if (activeKey && this.activeSessions.has(activeKey)) {
      throw new SessionBusyError(`Session ${requestedSessionId} is busy`)
    }
    if (activeKey) this.activeSessions.add(activeKey)

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs ?? 30 * 60_000)])
    let reportedSessionId = requestedSessionId

    try {
      if (requestedSessionId && adapter.checkSession) {
        try {
          await adapter.checkSession(request.profile, requestedSessionId, request.directory)
        } catch (error) {
          if (error instanceof NativeSessionUnavailable) throw error
          throw new NativeSessionUnavailable(error instanceof Error ? error.message : String(error), { cause: error })
        }
      }

      const turnInput: TurnRequest = {
        ...request,
        ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
        signal,
        ...(request.instructions && !adapter.separateInstructions
          ? { instructions: undefined, prompt: `${request.instructions}\n\n---\n\n${request.prompt}` }
          : {}),
        onSession: rawId => {
          const id = adapter.sessionIdSchema.parse(rawId)
          const key = this.sessionKey(request.profile, id)
          reportedSessionId = id
          if (activeKey === key) return
          if (!activeKey) {
            activeKey = key
            this.activeSessions.add(key)
          }
          request.onSession(id)
        },
      }

      const text = await adapter.run(turnInput)
      if (!reportedSessionId) {
        throw new Error(`${adapter.label} did not report a native session ID`)
      }
      return { sessionId: reportedSessionId, text }
    } finally {
      if (activeKey) this.activeSessions.delete(activeKey)
    }
  }
}
