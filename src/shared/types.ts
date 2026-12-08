import { z } from 'zod'

export const HarnessProviderSchema = z.enum(['antigravity', 'codex', 'claude', 'dsh'])
export type HarnessProvider = z.infer<typeof HarnessProviderSchema>

export const PermissionModeSchema = z.enum(['full-access', 'workspace-write', 'read-only'])
export type PermissionMode = z.infer<typeof PermissionModeSchema>

export const AbsolutePathSchema = z
  .string()
  .trim()
  .refine(value => value.startsWith('/') && !value.includes('\0'), 'Must be an absolute path')

export const BotSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-_]{0,63}$/, 'Use lowercase letters, numbers, hyphens, or underscores')

export const NativeSessionIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/, 'Invalid native session ID')

export const CommandNameSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    value => /^[\w.-]+$/.test(value) || (value.startsWith('/') && !value.includes('\0')),
    'Must be a command name or absolute path',
  )

export const HarnessConfigSchema = z.object({
  provider: HarnessProviderSchema.default('antigravity'),
  command: CommandNameSchema.optional(),
  home: AbsolutePathSchema.optional(),
  project: z.string().trim().min(1).optional(),
  modelProvider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  reasoningEffort: z.string().trim().min(1).optional(),
})
export type HarnessConfig = z.infer<typeof HarnessConfigSchema>

export const BoundSessionSchema = z.object({
  harness: HarnessProviderSchema,
  sessionId: NativeSessionIdSchema,
  name: z.string().trim().max(120).optional(),
  directory: AbsolutePathSchema.optional(),
  command: CommandNameSchema.optional(),
  home: AbsolutePathSchema.optional(),
})
export type BoundSession = z.infer<typeof BoundSessionSchema>

export const SessionPolicySchema = z.object({
  mode: z.enum(['isolated', 'bound']).default('isolated'),
  boundSession: BoundSessionSchema.optional(),
  chatOverrides: z.record(z.string(), BoundSessionSchema).default({}),
})
export type SessionPolicy = z.infer<typeof SessionPolicySchema>

export const WhitelistUserSchema = z.object({
  openId: z.string().trim().min(1),
  name: z.string().trim().optional(),
})
export type WhitelistUser = z.infer<typeof WhitelistUserSchema>

export const WhoCanAskSchema = z.object({
  mode: z.enum(['only_owner', 'whitelist', 'anyone']).default('only_owner'),
  ownerOpenId: z.string().trim().default(''),
  ownerName: z.string().trim().optional(),
  whitelist: z.array(WhitelistUserSchema).default([]),
})
export type WhoCanAsk = z.infer<typeof WhoCanAskSchema>

export const FeishuChatRuleSchema = z.object({
  chatId: z.string().trim().min(1),
  name: z.string().trim().optional(),
  trigger: z.enum(['mention', 'all']).default('mention'),
})
export type FeishuChatRule = z.infer<typeof FeishuChatRuleSchema>

export const FeishuScopeSchema = z.object({
  connectorId: z.string().trim().min(1).optional(),
  allowDm: z.boolean().default(true),
  allowOtherGroups: z.boolean().default(false),
  contextMessageCount: z.number().int().min(0).max(50).default(12),
  groups: z.array(FeishuChatRuleSchema).default([]),
  whoCanAsk: WhoCanAskSchema.default({
    mode: 'only_owner',
    ownerOpenId: '',
    whitelist: [],
  }),
})
export type FeishuScope = z.infer<typeof FeishuScopeSchema>

export const GuardrailsConfigSchema = z.object({
  redactOutboundSecrets: z.boolean().default(true),
  isolateUntrustedHistory: z.boolean().default(true),
  blockSensitiveFileLeak: z.boolean().default(true),
})
export type GuardrailsConfig = z.infer<typeof GuardrailsConfigSchema>

export const BotConfigSchema = z.object({
  id: z.string().trim().min(1),
  slug: BotSlugSchema,
  name: z.string().trim().min(1).max(80),
  avatar: z.string().trim().default('🤖'),
  description: z.string().trim().max(400).default(''),
  active: z.boolean().default(true),
  harness: HarnessConfigSchema.default({ provider: 'antigravity' }),
  permissionMode: PermissionModeSchema.default('full-access'),
  guardrails: GuardrailsConfigSchema.default({
    redactOutboundSecrets: true,
    isolateUntrustedHistory: true,
    blockSensitiveFileLeak: true,
  }),
  boundProject: AbsolutePathSchema.optional(),
  sessionPolicy: SessionPolicySchema.default({
    mode: 'isolated',
    chatOverrides: {},
  }),
  feishu: FeishuScopeSchema.default({
    allowDm: true,
    allowOtherGroups: false,
    contextMessageCount: 12,
    groups: [],
    whoCanAsk: { mode: 'only_owner', ownerOpenId: '', whitelist: [] },
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type BotConfig = z.infer<typeof BotConfigSchema>

export const CreateBotInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: BotSlugSchema.optional(),
  avatar: z.string().trim().optional(),
  description: z.string().trim().max(400).optional(),
  harness: HarnessConfigSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  boundProject: AbsolutePathSchema.optional(),
  soul: z.string().optional(),
})
export type CreateBotInput = z.input<typeof CreateBotInputSchema>

export const UpdateBotInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  avatar: z.string().trim().optional(),
  description: z.string().trim().max(400).optional(),
  active: z.boolean().optional(),
  harness: HarnessConfigSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  guardrails: GuardrailsConfigSchema.optional(),
  boundProject: AbsolutePathSchema.nullable().optional(),
  sessionPolicy: SessionPolicySchema.optional(),
  feishu: FeishuScopeSchema.optional(),
})
export type UpdateBotInput = z.input<typeof UpdateBotInputSchema>

export const FeishuConnectorConfigSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-_]{0,47}$/),
  name: z.string().trim().min(1).max(80),
  cli: AbsolutePathSchema,
  appId: z.string().trim().regex(/^cli_[A-Za-z0-9]+$/),
  botOpenId: z.string().trim().regex(/^ou_[A-Za-z0-9]+$/),
  botName: z.string().trim().default(''),
  brand: z.enum(['feishu', 'lark']).default('feishu'),
  managed: z.boolean().default(true),
  defaultOwnerOpenId: z.string().trim().optional(),
  defaultOwnerName: z.string().trim().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type FeishuConnectorConfig = z.infer<typeof FeishuConnectorConfigSchema>

export interface ConnectorRuntimeState {
  connectorId: string
  state: 'idle' | 'starting' | 'ready' | 'paused' | 'error' | 'setup-listening'
  detail: string
  boundActiveBots: number
  updatedAt: string
}

export interface FeishuChatItem {
  chatId: string
  name: string
  description?: string
  ownerId?: string
  chatMode?: string
}

export interface FeishuMemberItem {
  openId: string
  name: string
}

export interface BotFileEntry {
  path: string
  name: string
  kind: 'file' | 'directory'
  size?: number
  updatedAt?: string
  readonly?: boolean
}

export interface BotSessionRecord {
  id: string
  botId: string
  source: 'feishu'
  connectorId: string
  chatId: string
  chatName: string
  chatType: 'p2p' | 'group'
  threadKey: string
  rootMessageId: string
  title: string
  originUserId: string
  originUserName: string
  harness: HarnessProvider
  model?: string
  reasoningEffort?: string
  permissionMode: PermissionMode
  directory: string
  nativeSessionId?: string
  bound: boolean
  status: 'idle' | 'running' | 'completed' | 'failed' | 'stopped'
  lastError?: string
  turnCount: number
  lastMessagePreview: string
  createdAt: string
  updatedAt: string
}

export interface SessionTurnRecord {
  id: string
  sessionRecordId: string
  botId: string
  feishuMessageId: string
  replyMessageId?: string
  senderOpenId: string
  senderName: string
  userText: string
  assistantText?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'stopped'
  error?: string
  startedAt: string
  completedAt?: string
}

export interface PreviewMessage {
  role: string
  text: string
  tool?: string
  output?: string
  exitCode?: number
  at?: string
}

export interface SessionDetailView {
  session: BotSessionRecord
  turns: SessionTurnRecord[]
  nativeHistory?: {
    running: boolean
    messages: PreviewMessage[]
    truncated?: boolean
    nativeUrl?: string
    resumeCommand?: string
    error?: string
  }
}

export interface HarnessModelInfo {
  id: string
  label: string
  efforts: string[]
}

export interface HarnessModelCatalog {
  models: HarnessModelInfo[]
  defaultModel?: string
  provider?: string
}

export interface HarnessDescriptor {
  id: HarnessProvider
  label: string
  defaultCommand: string
  defaultHome: string
  homeVariable: string
  available: boolean
  resolvedCommand?: string
  modelOptions?: { provider?: 'optional' | 'required' }
}

export interface ScopeOverlapWarning {
  connectorId: string
  botIds: string[]
  botNames: string[]
  scope: string
  detail: string
}

export interface BotSummary {
  config: BotConfig
  workspaceDir: string
  memoryFileCount: number
  sessionCount: number
  runningSessions: number
  overlaps: ScopeOverlapWarning[]
}

export interface RuntimeLogEntry {
  id: string
  at: string
  level: 'info' | 'warn' | 'error'
  botId?: string
  connectorId?: string
  sessionId?: string
  message: string
}
